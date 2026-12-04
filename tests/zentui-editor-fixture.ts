import assert from "node:assert/strict";
import { bool, compile, obj, str } from "@earendil-works/pi-schema";
import { isFunction } from "@choco-pi/shared/runtime-values";
import {
  Editor,
  getKeybindings,
  stripTerminalSequences,
  visibleWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { makeTui } from "./helpers/host-fixtures.ts";
import type {
  CopyOutcome,
  SelectionClipboard,
} from "../packages/choco-pi-ui/extensions/zentui/editor-selection.ts";
import { loadZentuiModule } from "./zentui-build.ts";

export type FramedEditor = {
  focused: boolean;
  render(width: number): string[];
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  handleInput(data: string): void;
  setText(text: string): void;
  getText(): string;
  getExpandedText(): string;
  getCursor(): RuntimeValue;
  onExtensionShortcut?: (data: string) => boolean;
};

type EditorConfig = {
  components: { editor: { enabled: boolean; style: string; paddingRows: string } };
};

const EditorConfigSchema = compile(
  obj(
    {
      components: obj(
        { editor: obj({ enabled: bool(), style: str(), paddingRows: str() }, { open: true }) },
        { open: true },
      ),
    },
    { open: true },
  ),
);

type Constructor = new (...args: RuntimeValue[]) => FramedEditor;

function isFramedEditorClass(value: RuntimeValue): value is Constructor {
  return isFunction(value);
}

function editorClass(module: Record<string, RuntimeValue>, name: string): Constructor {
  const exported = module[name];
  assert.ok(isFramedEditorClass(exported), `the compiled package exports the ${name} class`);
  return exported;
}

function editorConfig(defaultConfig: RuntimeValue): EditorConfig {
  const config = structuredClone(defaultConfig);
  assert.ok(EditorConfigSchema.check(config), "the default config carries editor settings");
  return config;
}

export const WIDTH = 60;
export const EDITOR_THEME = {
  borderColor: (text: string) => text,
  selectList: {
    selectedPrefix: (text: string) => text,
    selectedText: (text: string) => text,
    description: (text: string) => text,
    scrollInfo: (text: string) => text,
    noMatch: (text: string) => text,
  },
};
const UI_THEME = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
const MODEL_META = {
  modelLabel: "model",
  modelId: "model",
  modelName: "Model",
  providerLabel: "Provider",
  sessionName: "",
};
export const TUI_FIXTURE = makeTui();

export function testClipboard(fail?: Error) {
  const copied: string[] = [];
  const reports: CopyOutcome[] = [];
  let copyOnSelect = false;
  const clipboard: SelectionClipboard = {
    write: (text) => {
      copied.push(text);
      if (fail) return Promise.reject(fail);
      return Promise.resolve();
    },
    copyOnSelect: () => copyOnSelect,
    report: (outcome) => {
      reports.push(outcome);
    },
  };
  return {
    clipboard,
    copied,
    reports,
    setCopyOnSelect: (enabled: boolean) => {
      copyOnSelect = enabled;
    },
  };
}

export const STYLES: [style: string, paddingRows: string][] = [
  ["opencode", "both"],
  ["opencode", "none"],
  ["opencode", "top"],
  ["opencode-copy-friendly", "both"],
  ["opencode-copy-friendly", "none"],
  ["minimalist", "none"],
];

export async function zentui(style: string, paddingRows: string, enabled = true) {
  const ui = await loadZentuiModule("ui.js");
  const { defaultConfig } = await loadZentuiModule("config.js");
  const config = editorConfig(defaultConfig);
  config.components.editor.enabled = enabled;
  config.components.editor.style = style;
  config.components.editor.paddingRows = paddingRows;
  const shared = (clipboard: SelectionClipboard) => [
    UI_THEME,
    () => config,
    () => MODEL_META,
    () => "high",
    undefined,
    undefined,
    clipboard,
  ];
  const Wrapped = editorClass(ui, "WrappedPolishedEditor");
  const Polished = editorClass(ui, "PolishedEditor");
  return {
    wrapped: (
      base: RuntimeValue = new Editor(TUI_FIXTURE, EDITOR_THEME),
      clipboard: SelectionClipboard = testClipboard().clipboard,
    ) => new Wrapped(base, ...shared(clipboard)),
    polished: (clipboard: SelectionClipboard = testClipboard().clipboard) =>
      new Polished(TUI_FIXTURE, EDITOR_THEME, getKeybindings(), ...shared(clipboard)),
  };
}

export function at(
  editor: FramedEditor,
  text: string,
  type: TuiMouseEvent["type"] = "click",
  width = WIDTH,
): TuiMouseEvent {
  const rows = editor.render(width).map((row) => stripTerminalSequences(row));
  const y = rows.findIndex((row) => row.includes(text));
  assert.ok(y >= 0, `no row shows ${text}`);
  const row = rows[y] ?? "";
  const x = visibleWidth(row.slice(0, row.indexOf(text)));
  return {
    type,
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y + 20,
    width,
    height: rows.length,
    shift: false,
    alt: false,
    ctrl: false,
    clickCount: 1,
  };
}
