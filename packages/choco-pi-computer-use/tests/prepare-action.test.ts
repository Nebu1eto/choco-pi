import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareAction,
  type ActionEnvironment,
  type ActionState,
  type PreparedAction,
} from "../src/actions.ts";
import type { UiAction } from "../src/contract.ts";
import type { OutlineNode } from "../src/outline.ts";

function outlineNode(ref: string, overrides: Partial<OutlineNode> = {}): OutlineNode {
  return {
    ref,
    role: "AXButton",
    subrole: "",
    identifier: "",
    title: ref,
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
    ...overrides,
  };
}

const NODES = new Map<string, OutlineNode>([
  ["@e1", outlineNode("@e1", { wireRef: "w1", canPress: true, actions: ["AXPress"] })],
  ["@e2", outlineNode("@e2", { role: "AXTextField", isTextInput: true, canSetValue: true })],
  [
    "@e3",
    outlineNode("@e3", {
      wireRef: "w3",
      role: "AXTextField",
      isTextInput: true,
      canSetValue: true,
    }),
  ],
  ["@e4", outlineNode("@e4", { wireRef: "w4", actions: ["AXShowMenu", "AXScrollToVisible"] })],
  ["@e5", outlineNode("@e5", { wireRef: "w5", actions: ["AXCustom"] })],
  ["@e6", outlineNode("@e6", { wireRef: "w6", canPress: true, pictureOnly: true })],
]);

function environment(overrides: Partial<ActionEnvironment> = {}): ActionEnvironment {
  return {
    headless: false,
    image: { width: 801, height: 601 },
    node: (ref) => {
      const found = NODES.get(ref);
      if (!found) throw new Error(`unknown ref ${ref}`);
      return found;
    },
    center: (node) => ({ x: Number(node.ref.slice(2)) * 10, y: 5 }),
    validatePoint: (x, y, label) => {
      if (x < 0 || y < 0) throw new Error(`${label ?? "Point"} is outside the image.`);
    },
    ...overrides,
  };
}

function prepare(
  action: UiAction,
  state: ActionState = { currentFocus: false },
  env: ActionEnvironment = environment(),
): PreparedAction {
  return prepareAction(action, state, env);
}

test("prepareAction: a padded pressable ref targets its wire ref", () => {
  const state: ActionState = { currentFocus: false, focusRef: "@e3" };
  assert.deepEqual(prepare({ action: "click", ref: " @e1 ", clickCount: 7 }, state), {
    action: "click",
    target: { ref: "w1" },
    params: { button: "left", clickCount: 3 },
    establishesFocus: false,
    wantsForeground: false,
    pointerOnly: false,
  });
  assert.equal(state.focusRef, undefined);
});

test("prepareAction: a padded text-input ref establishes focus and becomes the focus ref", () => {
  const textOnly: ActionState = { currentFocus: false };
  assert.deepEqual(prepare({ action: "click", ref: " @e2 " }, textOnly), {
    action: "click",
    target: { x: 20, y: 5 },
    params: { button: "left", clickCount: 1 },
    establishesFocus: true,
    wantsForeground: true,
    pointerOnly: false,
  });
  const wired: ActionState = { currentFocus: false };
  assert.deepEqual(prepare({ action: "click", ref: "  @e3" }, wired), {
    action: "click",
    target: { ref: "w3" },
    params: { button: "left", clickCount: 1 },
    establishesFocus: true,
    wantsForeground: false,
    pointerOnly: false,
  });
  assert.equal(wired.focusRef, "@e3");
});

test("prepareAction: a text input without a wire ref is clicked at its center and establishes focus", () => {
  const state: ActionState = { currentFocus: false };
  assert.deepEqual(prepare({ action: "press", ref: "@e2", button: "right" }, state), {
    action: "press",
    target: { x: 20, y: 5 },
    params: { button: "right", clickCount: 1 },
    establishesFocus: true,
    wantsForeground: true,
    pointerOnly: false,
  });
  assert.equal(state.focusRef, undefined);
});

test("prepareAction: clicking a wired text input records it as the focus ref", () => {
  const state: ActionState = { currentFocus: false };
  const prepared = prepare({ action: "click", ref: "@e3" }, state);
  assert.deepEqual(prepared.action === "click" ? prepared.target : undefined, { ref: "w3" });
  assert.equal(state.focusRef, "@e3");
});

test("prepareAction: a click on incidental-only or picture-only nodes falls back to the center point", () => {
  for (const ref of ["@e4", "@e6"]) {
    const prepared = prepare({ action: "click", ref });
    assert.ok(prepared.action === "click" && "x" in prepared.target, ref);
    assert.equal(prepared.wantsForeground, true, ref);
  }
});

test("prepareAction: a wired node without an AX click action is pointer-only", () => {
  const prepared = prepare({ action: "click", ref: "@e5" });
  assert.ok(prepared.action === "click");
  assert.deepEqual(prepared.target, { ref: "w5" });
  assert.equal(prepared.pointerOnly, true);
});

test("prepareAction: coordinate clicks want the foreground except in headless mode", () => {
  const visible = prepare({ action: "click", x: 3.5, y: 4 });
  const headless = prepare(
    { action: "click", x: 3.5, y: 4 },
    undefined,
    environment({ headless: true }),
  );
  assert.deepEqual(visible.action === "click" ? visible.target : undefined, { x: 3.5, y: 4 });
  assert.equal(visible.wantsForeground, true);
  assert.equal(headless.wantsForeground, false);
});

test("prepareAction: targetless typing reuses the remembered focus ref when there is no image", () => {
  const state: ActionState = { currentFocus: true, focusRef: "@e3" };
  const env = environment({ image: undefined });
  assert.deepEqual(prepare({ action: "typeText", text: "hi" }, state, env), {
    action: "typeText",
    target: { ref: "w3" },
    params: { text: "hi" },
    establishesFocus: false,
    wantsForeground: false,
    implicitFocus: false,
  });
  assert.equal(state.focusRef, "@e3");
});

test("prepareAction: targetless typing without current focus uses implicit focus", () => {
  assert.deepEqual(prepare({ action: "typeText" }), {
    action: "typeText",
    target: { focus: { x: 400, y: 300 } },
    params: { text: "" },
    establishesFocus: false,
    wantsForeground: false,
    implicitFocus: true,
  });
  const noImage = prepare(
    { action: "keypress", keys: ["a"] },
    undefined,
    environment({ image: undefined }),
  );
  assert.deepEqual(noImage.action === "keypress" ? noImage.target : undefined, { focus: {} });
});

test("prepareAction: a targetless keypress on the current focus wants the foreground", () => {
  const state: ActionState = { currentFocus: true, focusRef: "@e3" };
  assert.deepEqual(prepare({ action: "keypress", ref: "  ", keys: ["cmd", "a"] }, state), {
    action: "keypress",
    target: { focus: { x: 400, y: 300 } },
    params: { keys: ["cmd", "a"] },
    establishesFocus: false,
    wantsForeground: true,
    implicitFocus: false,
  });
  assert.equal(state.focusRef, "@e3");
});

test("prepareAction: keyboard input with a ref updates the focus ref", () => {
  const state: ActionState = { currentFocus: false, focusRef: "@e3" };
  prepare({ action: "typeText", ref: "@e1", text: "x" }, state);
  assert.equal(state.focusRef, undefined);
  prepare({ action: "keypress", ref: "@e3", keys: ["a"] }, state);
  assert.equal(state.focusRef, "@e3");
});

test("prepareAction: headless mode refuses targetless keyboard input", () => {
  const env = environment({ headless: true });
  assert.throws(() => prepare({ action: "typeText", text: "x" }, undefined, env), /headless/);
  assert.throws(() => prepare({ action: "keypress", keys: ["a"] }, undefined, env), /headless/);
});

test("prepareAction: scroll, drag, move and setText carry their parameters", () => {
  assert.deepEqual(prepare({ action: "scroll", x: 1, y: 2, scrollX: 20_000, scrollY: -3.4 }), {
    action: "scroll",
    target: { x: 1, y: 2 },
    params: { scrollX: 10_000, scrollY: -3 },
    establishesFocus: false,
    wantsForeground: false,
  });
  const path = [
    { x: 1, y: 1 },
    { x: 9, y: 9 },
  ];
  const drag = prepare({ action: "drag", path });
  assert.deepEqual(drag.action === "drag" ? [drag.target, drag.params] : [], [
    { x: 1, y: 1 },
    { path },
  ]);
  const move = prepare({ action: "moveMouse", ref: "@e1" });
  assert.deepEqual(move.action === "moveMouse" ? move.target : undefined, { ref: "w1" });
  const setText = prepare({ action: "setText", ref: "@e3" });
  assert.deepEqual(setText.action === "setText" ? setText.params : undefined, { text: "" });
});

test("prepareAction: missing targets and invalid parameters are refused", () => {
  assert.throws(() => prepare({ action: "click" }), /requires either ref or both x and y/);
  assert.throws(() => prepare({ action: "keypress", ref: "@e1", keys: [] }), /at least one key/);
  assert.throws(() => prepare({ action: "drag", x: 1, y: 1, path: [] }), /at least two points/);
  assert.throws(
    () =>
      prepare({
        action: "drag",
        path: [
          { x: 1, y: 1 },
          { x: -1, y: 1 },
        ],
      }),
    /Drag point 2/,
  );
});
