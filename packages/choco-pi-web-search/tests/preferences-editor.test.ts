import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme("dark", false);

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-web-search-pref-editor-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { buildWebSearchPreferencesSection, waitForWebSearchPreferenceWrites } =
  await import("../preferences-section.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const KEYS = new Map([
  ["up", "\x1b[A"],
  ["down", "\x1b[B"],
  ["shift+up", "\x1b[1;2A"],
  ["shift+down", "\x1b[1;2B"],
  ["enter", "\r"],
  ["escape", "\x1b"],
  ["backspace", "\x7f"],
  ["delete", "\x1b[3~"],
]);

function key(name: string): string {
  return KEYS.get(name) ?? name;
}

interface SavedChange {
  updates: string;
  removeKeys: readonly string[] | undefined;
}

function createSection(priority: string[], failSave = false) {
  const saved: SavedChange[] = [];
  const state = {
    priority,
    summaryEnabled: true,
    summaryModel: "auto",
    attemptTimeoutSeconds: 25,
    allowBilledApiFallback: false,
  };
  const section = buildWebSearchPreferencesSection({
    state,
    priorityChoices: ["exa", "kagi", "openai-codex/gpt-6.1-terra"],
    summaryModelChoices: [],
    save: (updates, removeKeys) => {
      saved.push({ updates: JSON.stringify(updates), removeKeys });
      return failSave ? Promise.reject(new Error("disk full")) : Promise.resolve();
    },
  });
  return { section, state, saved };
}

function openPriorityEditor(priority: string[]) {
  const { section } = createSection(priority);
  const item = section.buildItems()[0];
  assert.ok(item?.submenu);
  const finished: Array<string | undefined> = [];
  const editor = item.submenu("ignored", (value) => {
    finished.push(value);
  });
  return { editor, finished };
}

function drive(priority: string[], keys: string[]) {
  const { editor, finished } = openPriorityEditor(priority);
  const frames = keys.map((name) => {
    editor.handleInput?.(key(name));
    return name + "\n" + editor.render(80).join("\n");
  });
  return { frames, finished };
}

test("priority editor navigation, reordering, removal, reset, and saving", (t) => {
  t.assert.snapshot([
    drive(
      ["exa", "kagi", "brave"],
      [
        "down",
        "shift+down",
        "D",
        "]",
        "up",
        "shift+up",
        "U",
        "[",
        "up",
        "up",
        "down",
        "x",
        "backspace",
        "delete",
        "X",
        "enter",
      ],
    ),
    drive(["exa", "kagi"], ["R", "r", "escape", "escape"]),
    drive(["exa", "kagi", "brave", "custom"], ["x", "down", "backspace", "delete", "X", "enter"]),
    drive(["exa", "kagi"], ["down", "enter"]),
    drive(["exa"], ["escape"]),
    drive(["exa"], ["up", "enter", "escape", "A", "enter", "a", "down", "enter", "enter"]),
  ]);
});

test("preferences section rejects invalid changes and rolls back failed saves", async (t) => {
  const { section, state, saved } = createSection(["exa"]);
  const rejected = [
    section.handleChange("webSearch.priority", "not a provider!!"),
    section.handleChange("webSearch.summary", "maybe"),
    section.handleChange("webSearch.attemptTimeoutSeconds", "abc"),
    section.handleChange("webSearch.attemptTimeoutSeconds", "4"),
    section.handleChange("webSearch.attemptTimeoutSeconds", "121"),
    section.handleChange("webSearch.allowBilledApiFallback", "yes"),
    section.handleChange("webSearch.unknown", "x"),
  ];
  const accepted = [
    section.handleChange("webSearch.summaryModel", "  "),
    section.handleChange("webSearch.summaryModel", " openai/gpt "),
    section.handleChange("webSearch.priority", ""),
    section.handleChange("webSearch.attemptTimeoutSeconds", " 120 "),
  ];
  await waitForWebSearchPreferenceWrites();
  t.assert.snapshot({ rejected, accepted, saved, state });

  const failing = createSection(["kagi"], true);
  failing.section.handleChange("webSearch.allowBilledApiFallback", "on");
  assert.equal(failing.state.allowBilledApiFallback, true);
  await waitForWebSearchPreferenceWrites();
  assert.equal(failing.state.allowBilledApiFallback, false);
  assert.deepEqual(failing.state.priority, ["kagi"]);
});
