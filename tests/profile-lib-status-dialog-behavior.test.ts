import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import statusCommands, {
  openStatusTab,
  type TextTabId,
} from "../profile/extensions/status-commands.ts";
import {
  makeExtensionAPI,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  makeTerminal,
  makeTui,
  PlainTheme,
} from "./helpers/host-fixtures.ts";
import { mountingCustom, type MountedComponent } from "./test-fixtures.ts";

const TAB = "\t";
const SHIFT_TAB = "\u001b[Z";
const CTRL_O = "\u000f";
const ENTER = "\r";
const ESCAPE = "\u001b";

class MarkingTheme extends PlainTheme {
  override fg(color: ThemeColor, text: string): string {
    return `<${color}>${text}</${color}>`;
  }
}

type Notice = { message: string; level: string | undefined };

type OpenedDialog = {
  current(): MountedComponent;
  mounts(): number;
  nextMount(): Promise<void>;
  notices: Notice[];
  completion: Promise<void>;
};

function statusSessionManager() {
  return makeReadonlySessionManager({
    getEntries: () => [],
    buildContextEntries: () => [],
    getSessionName: () => undefined,
    getSessionId: () => "dialog-behavior",
    getSessionFile: () => undefined,
    getHeader: () => null,
  });
}

async function openDialog(tab: TextTabId): Promise<OpenedDialog> {
  const mounted: MountedComponent[] = [];
  let waiters: Array<() => void> = [];
  const nextMount = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  const firstMount = nextMount();
  const notices: Notice[] = [];
  statusCommands(makeExtensionAPI({ getThinkingLevel: () => "medium" }));
  const custom = mountingCustom({
    tui: makeTui(makeTerminal({ rows: 200 })),
    theme: new MarkingTheme(),
    drive: (component) => {
      mounted.push(component);
      const ready = waiters;
      waiters = [];
      for (const resolve of ready) resolve();
    },
  });
  const ctx: ExtensionCommandContext = makeExtensionCommandContext({
    cwd: process.cwd(),
    mode: "tui",
    model: undefined,
    sessionManager: statusSessionManager(),
    getContextUsage: () => undefined,
    getSystemPrompt: () => "system prompt",
    getSystemPromptOptions: () => ({ cwd: process.cwd(), contextFiles: [], skills: [] }),
    ui: makeExtensionUIContext({
      theme: new MarkingTheme(),
      custom,
      notify: (message, level) => {
        notices.push({ message, level });
      },
    }),
  });
  const completion = openStatusTab(ctx, "medium", tab);
  await firstMount;
  return {
    current: () => {
      const component = mounted.at(-1);
      assert.ok(component, "the dialog mounted");
      return component;
    },
    mounts: () => mounted.length,
    nextMount,
    notices,
    completion,
  };
}

function activeTab(dialog: OpenedDialog): string | undefined {
  const screen = dialog.current().render(200).join("\n");
  return /<accent>\s*(\S+)\s*<\/accent>/u.exec(screen)?.[1];
}

function screenText(dialog: OpenedDialog): string {
  return dialog.current().render(200).join("\n");
}

async function closeWith(dialog: OpenedDialog, key: string): Promise<void> {
  dialog.current().handleInput?.(key);
  await dialog.completion;
}

test("Tab, Shift+Tab and digits move between status tabs in order and wrap around", async () => {
  const dialog = await openDialog("status");
  try {
    assert.equal(activeTab(dialog), "Status");
    const visited: Array<string | undefined> = [];
    for (const key of [TAB, TAB, SHIFT_TAB, "5", TAB, SHIFT_TAB, "3"]) {
      dialog.current().handleInput?.(key);
      visited.push(activeTab(dialog));
    }
    assert.deepEqual(visited, [
      "Context",
      "Usage",
      "Context",
      "Statistics",
      "Status",
      "Statistics",
      "Usage",
    ]);
  } finally {
    await closeWith(dialog, ESCAPE);
  }
});

test("Ctrl+O toggles an expandable tab between expanded and collapsed", async () => {
  const dialog = await openDialog("status");
  try {
    assert.ok(screenText(dialog).includes("Ctrl+O expands"));
    dialog.current().handleInput?.(CTRL_O);
    assert.ok(screenText(dialog).includes("Ctrl+O collapses"));
    dialog.current().handleInput?.(CTRL_O);
    assert.ok(screenText(dialog).includes("Ctrl+O expands"));
  } finally {
    await closeWith(dialog, ESCAPE);
  }
});

test("the usage tab offers no expansion and Ctrl+O leaves its hint unchanged", async () => {
  const dialog = await openDialog("usage");
  try {
    const before = screenText(dialog);
    assert.ok(!before.includes("Ctrl+O"));
    assert.ok(before.includes("r uses a saved ChatGPT reset"));
    dialog.current().handleInput?.(CTRL_O);
    assert.ok(!screenText(dialog).includes("Ctrl+O"));
  } finally {
    await closeWith(dialog, ESCAPE);
  }
});

for (const [name, key] of [
  ["Enter", ENTER],
  ["Escape", ESCAPE],
] as const) {
  test(`${name} closes a text tab and settles the command`, async () => {
    const dialog = await openDialog("context");
    await closeWith(dialog, key);
    assert.equal(dialog.mounts(), 1);
  });
}

test("r on the usage tab runs the reset flow and reopens the usage tab", async () => {
  const dialog = await openDialog("usage");
  const reopened = dialog.nextMount();
  dialog.current().handleInput?.("r");
  await reopened;
  try {
    assert.equal(dialog.mounts(), 2);
    assert.equal(activeTab(dialog), "Usage");
  } finally {
    await closeWith(dialog, ESCAPE);
  }
});
