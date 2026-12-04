import {
  isNumber,
  isRuntimeMap,
  isRuntimeRecord,
  type RuntimeValue,
} from "../profile/extensions/lib/runtime-values.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorComponent, type EditorTheme } from "@earendil-works/pi-tui";
import {
  createPromptEditor,
  createPromptStashController,
  decoratePromptEditor,
  installPromptEditorWhenReady,
  readPromptStash,
  wrapPromptEditorFactory,
  type PromptStash,
  type PromptStashStore,
} from "../profile/extensions/prompt-editor.ts";
import {
  loadFixtureExtension,
  makeExtensionContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  makeTui,
  testKeybindings,
} from "./helpers/host-fixtures.ts";
import { ownPropertyValue } from "./helpers/runtime-load.ts";

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

type EditorFixtureInternals = EditorComponent & {
  state: { lines: string[]; cursorLine: number; cursorCol: number };
  pastes: Map<number, string>;
  pasteCounter: number;
};

const EDITOR_THEME: EditorTheme = {
  borderColor: (text) => text,
  selectList: {
    selectedPrefix: (text) => text,
    selectedText: (text) => text,
    description: (text) => text,
    scrollInfo: (text) => text,
    noMatch: (text) => text,
  },
};

const ZENTUI_FACTORY_KEY = Symbol.for("pi-zentui.editor-factory");

class SubmittingEditor extends Editor {
  override handleInput(data: string): void {
    if (data === "\r") this.onSubmit?.(this.getText());
  }
}

function hasFixtureInternals(editor: EditorComponent): editor is EditorFixtureInternals {
  return (
    isRuntimeRecord(ownPropertyValue(editor, "state")) &&
    isRuntimeMap(ownPropertyValue(editor, "pastes")) &&
    isNumber(ownPropertyValue(editor, "pasteCounter"))
  );
}

function editorFixture(initialText = "draft"): EditorComponent {
  const editor = new SubmittingEditor(makeTui(), EDITOR_THEME);
  editor.setText(initialText);
  return editor;
}

function memoryStore(): PromptStashStore & { value: PromptStash | undefined } {
  return {
    value: undefined,
    get() {
      return readPromptStash(this.value);
    },
    set(next) {
      this.value = next;
    },
  };
}

type Harness = {
  emit(name: string, event: RuntimeValue): RuntimeValue;
  widgets: Array<string[] | undefined>;
  scheduled: Array<() => void>;
  current: EditorFactory | undefined;
  build(requestRender?: () => void): EditorFixtureInternals;
};

function zentuiFactory(text = ""): EditorFactory {
  const factory: EditorFactory = () => editorFixture(text);
  return Object.assign(factory, { [ZENTUI_FACTORY_KEY]: true });
}

function factoryOwnership(factory: EditorFactory | undefined): RuntimeValue {
  return ownPropertyValue(factory, ZENTUI_FACTORY_KEY);
}

async function startHarness(store: PromptStashStore): Promise<Harness> {
  const scheduled: Array<() => void> = [];
  const extension = await loadFixtureExtension(
    createPromptEditor({
      store,
      agentDir: () => "/nonexistent/choco-pi-prompt-editor-agent",
      schedule: (callback) => scheduled.push(callback),
    }),
  );
  const harness: Harness = {
    widgets: [],
    scheduled,
    current: zentuiFactory(),
    emit(name, event) {
      let result: RuntimeValue;
      for (const handler of extension.handlers(name)) result = handler(event, ctx);
      return result;
    },
    build(requestRender = () => {}) {
      const factory = harness.current;
      assert.ok(factory);
      const tui = makeTui();
      tui.requestRender = requestRender;
      const editor = factory(tui, EDITOR_THEME, testKeybindings());
      assert.ok(hasFixtureInternals(editor), "the factory builds an Editor");
      return editor;
    },
  };
  const ctx = makeExtensionContext({
    mode: "tui",
    cwd: "/nonexistent/choco-pi-prompt-editor-test",
    sessionManager: makeReadonlySessionManager({
      getSessionId: () => "prompt-editor-test-session",
    }),
    ui: makeExtensionUIContext({
      setWidget: (_key, content) => {
        harness.widgets.push(Array.isArray(content) ? content : undefined);
      },
      getEditorComponent: () => harness.current,
      setEditorComponent: (factory) => {
        harness.current = factory;
      },
    }),
  });
  const started = harness.emit("session_start", { type: "session_start", reason: "startup" });
  if (started instanceof Promise) await started;
  return harness;
}

function inputEvent(source: InputEvent["source"]): InputEvent {
  return { type: "input", text: "hello", source };
}

test("prompt stash decorates the Zentui editor without changing Editor identity", () => {
  const editor = editorFixture();
  let stashed = false;
  let renders = 0;
  const decorated = decoratePromptEditor(
    editor,
    (value) => {
      stashed = value;
    },
    () => {
      renders++;
    },
  );

  assert.equal(decorated, editor);
  assert.equal(decorated instanceof Editor, true);
  decorated.handleInput("\x13");
  assert.equal(decorated.getText(), "");
  assert.equal(stashed, true);
  decorated.handleInput("\x13");
  assert.equal(decorated.getText(), "draft");
  assert.equal(stashed, false);
  assert.equal(renders, 1);
});

test("prompt factory preserves Zentui ownership symbols and editor identity", () => {
  const base = zentuiFactory("draft");
  const wrapped = wrapPromptEditorFactory(base, { onStashChange: () => {} });
  const editor = wrapped(makeTui(), EDITOR_THEME, testKeybindings());

  assert.equal(factoryOwnership(wrapped), true);
  assert.equal(editor instanceof Editor, true);
});

test("prompt editor installation waits for the standalone Zentui factory", () => {
  const plain: EditorFactory = () => editorFixture();
  const zentui = Object.assign(plain.bind(undefined), {
    [ZENTUI_FACTORY_KEY]: true,
  });
  let current = plain;
  const scheduled: Array<() => void> = [];
  installPromptEditorWhenReady(
    {
      getEditorComponent: () => current,
      setEditorComponent: (factory) => {
        current = factory;
      },
    },
    { onStashChange: () => {} },
    () => true,
    {
      schedule: (callback) => scheduled.push(callback),
    },
  );

  scheduled.shift()?.();
  assert.equal(current, plain);
  current = zentui;
  scheduled.shift()?.();
  assert.notEqual(current, zentui);
  assert.equal(factoryOwnership(current), true);
});

test("submitting while stashed does not restore the draft", () => {
  const store = memoryStore();
  const editor = decoratePromptEditor(
    editorFixture(),
    () => {},
    () => {},
    {
      store,
      controller: createPromptStashController(),
      generation: 0,
    },
  );
  let submitted: string | undefined;
  editor.onSubmit = (text) => {
    submitted = text;
  };

  editor.handleInput("\x13");
  editor.handleInput("\r");
  assert.equal(submitted, "");
  assert.equal(editor.getText(), "");
  assert.deepEqual(store.get()?.state.lines, ["draft"]);
});

test("an async submit handler leaves the stash intact", () => {
  const store = memoryStore();
  const editor = decoratePromptEditor(
    editorFixture(),
    () => {},
    () => {},
    {
      store,
      controller: createPromptStashController(),
      generation: 0,
    },
  );
  let pending: Promise<void> | undefined;
  editor.onSubmit = () => {
    pending = new Promise<void>(() => {});
  };

  editor.handleInput("\x13");
  editor.handleInput("\r");
  assert.ok(pending);
  assert.equal(editor.getText(), "");
  assert.deepEqual(store.get()?.state.lines, ["draft"]);
});

test("an interactive input event restores lines, cursor, and pastes", async () => {
  const store = memoryStore();
  const harness = await startHarness(store);
  harness.scheduled.shift()?.();
  let renders = 0;
  const decorated = harness.build(() => {
    renders++;
  });
  decorated.state = { lines: ["first", "[paste #1]"], cursorLine: 1, cursorCol: 3 };
  decorated.pastes = new Map([[1, "pasted body"]]);
  decorated.pasteCounter = 1;
  decorated.handleInput("\x13");
  assert.equal(decorated.getText(), "");
  assert.deepEqual(harness.widgets.at(-1), ["Prompt stashed - Ctrl+S to restore"]);

  assert.equal(harness.emit("input", inputEvent("extension")), undefined);
  assert.equal(decorated.getText(), "");
  assert.notEqual(store.get(), undefined);
  assert.equal(renders, 0);

  assert.equal(harness.emit("input", inputEvent("interactive")), undefined);
  assert.deepEqual(decorated.state, {
    lines: ["first", "[paste #1]"],
    cursorLine: 1,
    cursorCol: 3,
  });
  assert.deepEqual([...decorated.pastes], [[1, "pasted body"]]);
  assert.equal(decorated.pasteCounter, 1);
  assert.equal(store.get(), undefined);
  assert.equal(harness.widgets.at(-1), undefined);
  assert.equal(renders, 1);
});

test("a replacement editor sharing the store sees the stash", () => {
  const store = memoryStore();
  const controller = createPromptStashController();
  const binding = { store, controller, generation: controller.generation };
  const first = decoratePromptEditor(
    editorFixture(),
    () => {},
    () => {},
    binding,
  );
  first.handleInput("\x13");

  const changes: boolean[] = [];
  const second = decoratePromptEditor(
    editorFixture(""),
    (value) => changes.push(value),
    () => {},
    binding,
  );
  assert.deepEqual(changes, [true]);
  second.handleInput("\x13");
  assert.equal(second.getText(), "draft");
  assert.deepEqual(changes, [true, false]);
});

test("session_start re-shows the stash widget when the store holds a draft", async () => {
  const store = memoryStore();
  store.set({
    state: { lines: ["kept"], cursorLine: 0, cursorCol: 4 },
    pastes: new Map(),
    pasteCounter: 0,
  });
  const harness = await startHarness(store);
  assert.deepEqual(harness.widgets, [["Prompt stashed - Ctrl+S to restore"]]);
  harness.emit("session_shutdown", { type: "session_shutdown" });
});

test("restore is a no-op once the session generation changes", async () => {
  const store = memoryStore();
  const controller = createPromptStashController();
  const editor = decoratePromptEditor(
    editorFixture(),
    () => {},
    () => {},
    {
      store,
      controller,
      generation: controller.generation,
    },
  );
  editor.handleInput("\x13");
  controller.advance();
  assert.equal(controller.restore(), false);
  assert.equal(editor.getText(), "");
  assert.notEqual(store.get(), undefined);

  const harness = await startHarness(store);
  harness.scheduled.shift()?.();
  const live = harness.build();
  harness.emit("session_shutdown", { type: "session_shutdown" });
  harness.emit("input", inputEvent("interactive"));
  assert.equal(live.getText(), "");
  assert.notEqual(store.get(), undefined);
});

test("closing a dialog re-decorates a fresh Zentui editor factory", async () => {
  const store = memoryStore();
  const harness = await startHarness(store);
  harness.scheduled.shift()?.();
  const installed = harness.current;
  harness.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "custom" });
  assert.equal(harness.scheduled.length, 0);

  const fresh = zentuiFactory();
  harness.current = fresh;
  harness.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "custom" });
  harness.scheduled.shift()?.();
  assert.notEqual(harness.current, fresh);
  assert.notEqual(harness.current, installed);

  const editor = harness.build();
  editor.setText("draft");
  editor.handleInput("\x13");
  assert.equal(editor.getText(), "");
  assert.notEqual(store.get(), undefined);
  harness.emit("input", inputEvent("interactive"));
  assert.equal(editor.getText(), "draft");
  assert.equal(store.get(), undefined);
});
