import assert from "node:assert/strict";
import test from "node:test";
import {
  CombinedAutocompleteProvider,
  Editor,
  type AutocompleteItem,
} from "@earendil-works/pi-tui";
import {
  AUTOCOMPLETE_ANYWHERE_BRIDGE,
  installAutocompleteAnywhere,
  isAutocompleteSuppressedContext,
  SLASH_COMPLETION_ITEM,
  slashTokenBeforeCursor,
} from "../profile/extensions/lib/autocomplete-anywhere.ts";
import { isFunction, type RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { globalPropertyValue } from "./helpers/runtime-load.ts";

const PATCHED_EDITOR_METHODS = ["isAtStartOfMessage", "isInSlashCommandContext"];
const PATCHED_PROVIDER_METHODS = ["getSuggestions", "applyCompletion"];

type PropertyOwner = Editor | CombinedAutocompleteProvider | AutocompleteItem;

type EditorProbe = (this: RuntimeValue, ...args: string[]) => RuntimeValue;

function ownValue(owner: PropertyOwner, key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
  return value;
}

function isEditorProbe(value: RuntimeValue): value is EditorProbe {
  return isFunction(value);
}

function snapshotProperties(owner: PropertyOwner, keys: readonly PropertyKey[]): () => void {
  const saved = keys.map((key) => [key, ownValue(owner, key)] as const);
  return () => {
    for (const [key, value] of saved) Reflect.set(owner, key, value);
  };
}

function snapshotBridge(): () => void {
  const originalBridge = globalPropertyValue(AUTOCOMPLETE_ANYWHERE_BRIDGE);
  return () => {
    if (originalBridge === undefined)
      Reflect.deleteProperty(globalThis, AUTOCOMPLETE_ANYWHERE_BRIDGE);
    else Reflect.set(globalThis, AUTOCOMPLETE_ANYWHERE_BRIDGE, originalBridge);
  };
}

function withInstalledPatches(run: () => void | Promise<void>) {
  return async () => {
    const restorers = [
      snapshotProperties(Editor.prototype, PATCHED_EDITOR_METHODS),
      snapshotProperties(CombinedAutocompleteProvider.prototype, PATCHED_PROVIDER_METHODS),
      snapshotBridge(),
    ];
    Reflect.deleteProperty(globalThis, AUTOCOMPLETE_ANYWHERE_BRIDGE);
    try {
      installAutocompleteAnywhere();
      await run();
    } finally {
      for (const restore of restorers) restore();
    }
  };
}

test("suppression tracks fenced code across lines", () => {
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["```", "code"], cursorLine: 1, cursorCol: 4 }),
    true,
  );
  assert.equal(
    isAutocompleteSuppressedContext({
      lines: ["```", "code", "```", "normal"],
      cursorLine: 3,
      cursorCol: 6,
    }),
    false,
  );
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["~~~", "code"], cursorLine: 1, cursorCol: 4 }),
    true,
  );
  assert.equal(
    isAutocompleteSuppressedContext({
      lines: ["~~~", "code", "~~~", "normal"],
      cursorLine: 3,
      cursorCol: 6,
    }),
    false,
  );
});

test("suppression includes the fence line itself on any line", () => {
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["plain", "```"], cursorLine: 1, cursorCol: 3 }),
    true,
  );
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["plain", "  ~~~"], cursorLine: 1, cursorCol: 5 }),
    true,
  );
});

test("suppression detects blockquotes and open inline code", () => {
  assert.equal(
    isAutocompleteSuppressedContext({
      lines: ["plain", "  > quoted"],
      cursorLine: 1,
      cursorCol: 10,
    }),
    true,
  );
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["plain", "use `code"], cursorLine: 1, cursorCol: 9 }),
    true,
  );
  assert.equal(
    isAutocompleteSuppressedContext({
      lines: ["plain", "use `code`"],
      cursorLine: 1,
      cursorCol: 10,
    }),
    false,
  );
  assert.equal(
    isAutocompleteSuppressedContext({ lines: ["plain", "normal"], cursorLine: 1, cursorCol: 6 }),
    false,
  );
});

test("slash tokens require a whitespace boundary", () => {
  assert.equal(slashTokenBeforeCursor("/re"), "/re");
  assert.equal(slashTokenBeforeCursor("text /re"), "/re");
  assert.equal(slashTokenBeforeCursor("/usr/bi"), "/usr/bi");
  assert.equal(slashTokenBeforeCursor("src/f"), undefined);
  assert.equal(slashTokenBeforeCursor("@"), undefined);
  assert.equal(slashTokenBeforeCursor("   /re"), "/re");
});

const commands = [
  { name: "reload", argumentHint: "", description: "Reload extensions" },
  { name: "review", description: "Review changes" },
];

test(
  "provider suggests marked commands after text and at line start",
  withInstalledPatches(async () => {
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    for (const [line, cursorCol] of [
      ["text /rel", 9],
      ["/rel", 4],
    ] as const) {
      const suggestions = await provider.getSuggestions([line], 0, cursorCol, {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(suggestions?.prefix, "/rel");
      const reload = suggestions?.items.find((item) => item.value === "reload");
      assert.ok(reload);
      assert.equal(ownValue(reload, SLASH_COMPLETION_ITEM), true);
      assert.equal(
        Object.prototype.propertyIsEnumerable.call(reload, SLASH_COMPLETION_ITEM),
        false,
      );
    }
  }),
);

test(
  "provider suppresses completion inside inline code",
  withInstalledPatches(async () => {
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    const suggestions = await provider.getSuggestions(["see `code /rel`"], 0, 14, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(suggestions, null);
  }),
);

test(
  "marked command completion replaces only the slash token",
  withInstalledPatches(async () => {
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    const suggestions = await provider.getSuggestions(["edit /re"], 0, 8, {
      signal: AbortSignal.timeout(5000),
    });
    const reload = suggestions?.items.find((item) => item.value === "reload");
    assert.ok(reload);
    assert.deepEqual(provider.applyCompletion(["edit /re"], 0, 8, reload, "/re"), {
      lines: ["edit /reload "],
      cursorLine: 0,
      cursorCol: 13,
    });
  }),
);

test(
  "unmarked completion items retain the host path behavior",
  withInstalledPatches(() => {
    const provider = new CombinedAutocompleteProvider(commands, process.cwd());
    const item: AutocompleteItem = { value: "src/file.ts", label: "file.ts" };
    assert.deepEqual(provider.applyCompletion(["open src/f"], 0, 10, item, "src/f"), {
      lines: ["open src/file.ts"],
      cursorLine: 0,
      cursorCol: 16,
    });
  }),
);

function editorFixture(lines: string[], cursorLine: number, cursorCol: number): RuntimeValue {
  const fixture: unknown = Object.create(Editor.prototype, {
    state: { configurable: true, writable: true, value: { lines, cursorLine, cursorCol } },
  });
  return fixture;
}

function callEditorMethod(name: string, editor: RuntimeValue, ...args: string[]): RuntimeValue {
  const probe = ownValue(Editor.prototype, name);
  assert.ok(isEditorProbe(probe), `Editor.prototype.${name} is a method`);
  return probe.call(editor, ...args);
}

test(
  "editor slash context works on later lines and after text",
  withInstalledPatches(() => {
    const start = editorFixture(["plain", "next /"], 1, 6);
    const middle = editorFixture(["use /reload now"], 0, 7);
    assert.equal(callEditorMethod("isAtStartOfMessage", start), true);
    assert.equal(callEditorMethod("isInSlashCommandContext", middle, "use /re"), true);
  }),
);

test(
  "editor slash context is suppressed in fences and ignores ordinary paths",
  withInstalledPatches(() => {
    const fenced = editorFixture(["```", "/"], 1, 1);
    const path = editorFixture(["src/fa"], 0, 6);
    assert.equal(callEditorMethod("isAtStartOfMessage", fenced), false);
    assert.equal(callEditorMethod("isInSlashCommandContext", fenced, "/"), false);
    assert.equal(callEditorMethod("isInSlashCommandContext", path, "src/fa"), false);
  }),
);
