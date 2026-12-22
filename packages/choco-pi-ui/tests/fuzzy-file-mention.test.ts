import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Editor, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { makeTui } from "../../../tests/helpers/host-fixtures.ts";
import { fuzzyFileMentionsEnabled } from "../../../profile/extensions/prompt-editor.ts";
import {
  applyFileMention,
  extractFileMention,
  FuzzyFileMentionProvider,
  mentionValue,
} from "../extensions/fuzzy-mention/editor.ts";
import { IgnoreAwareFileCache, loadRgFileList } from "../extensions/fuzzy-mention/file-cache.ts";
import { matchFileMention, rankFileMentions } from "../extensions/fuzzy-mention/matcher.ts";

test("subsequence matcher resolves conceptframe to concept.frame.ts", () => {
  assert.equal(matchFileMention("conceptframe", "concept.frame.ts"), "subsequence");
  assert.deepEqual(rankFileMentions("conceptframe", ["other.ts", "concept.frame.ts"]), [
    { path: "concept.frame.ts", kind: "subsequence" },
  ]);
});

test("ranking is exact prefix, contiguous substring, then subsequence", () => {
  assert.deepEqual(
    rankFileMentions("abc", ["src/a-b-c.ts", "src/xabc.ts", "abc/deep/path.ts", "abc.ts"]),
    [
      { path: "abc.ts", kind: "exact-prefix" },
      { path: "abc/deep/path.ts", kind: "exact-prefix" },
      { path: "src/xabc.ts", kind: "contiguous" },
      { path: "src/a-b-c.ts", kind: "subsequence" },
    ],
  );
});

test("ranking ties use path depth, then path length", () => {
  assert.deepEqual(
    rankFileMentions("needle", [
      "src/long-needle-name.ts",
      "a/b/needle.ts",
      "x/needle.ts",
      "needle/with/more/depth.ts",
      "needle-longer.ts",
    ]).map(({ path }) => path),
    [
      "needle-longer.ts",
      "needle/with/more/depth.ts",
      "x/needle.ts",
      "src/long-needle-name.ts",
      "a/b/needle.ts",
    ],
  );
});

test("file cache coalesces loads and refreshes after its TTL", async () => {
  let now = 10;
  let loads = 0;
  const cache = new IgnoreAwareFileCache(
    "/repo",
    5,
    () => {
      loads++;
      return Promise.resolve([`file-${loads}.ts`]);
    },
    () => now,
  );

  const [first, peer] = await Promise.all([cache.getFiles(), cache.getFiles()]);
  assert.deepEqual(first, ["file-1.ts"]);
  assert.deepEqual(peer, ["file-1.ts"]);
  assert.equal(loads, 1);

  now = 16;
  assert.deepEqual(await cache.getFiles(), ["file-2.ts"]);
  assert.equal(loads, 2);
});

test("rg file loader honors ignore files", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "fuzzy-mention-files-"));
  try {
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(cwd, "ignored.ts"), "ignored\n");
    writeFileSync(join(cwd, "src", "visible.ts"), "visible\n");
    assert.deepEqual(await loadRgFileList(cwd), ["src/visible.ts"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const slashOnlyBase = (): AutocompleteProvider => ({
  triggerCharacters: ["/"],
  getSuggestions(lines, cursorLine, cursorCol) {
    const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
    if (/@(?:"[^"]*|[^\s@]*)$/u.test(before)) return Promise.resolve(null);
    return Promise.resolve({ prefix: "/", items: [{ value: "/help", label: "/help" }] });
  },
  applyCompletion(lines, cursorLine, cursorCol) {
    return { lines, cursorLine, cursorCol };
  },
});

test("provider owns @ mentions and delegates slash completion", async () => {
  let delegated = 0;
  const base = slashOnlyBase();
  const countingBase: AutocompleteProvider = {
    ...base,
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      delegated++;
      return base.getSuggestions(lines, cursorLine, cursorCol, options);
    },
  };
  const cache = new IgnoreAwareFileCache("/repo", 1_000, () =>
    Promise.resolve(["concept.frame.ts", "notes.md"]),
  );
  const provider = new FuzzyFileMentionProvider(countingBase, cache, () => true);
  const signal = new AbortController().signal;

  const mention = await provider.getSuggestions(["see @conceptframe"], 0, 17, { signal });
  assert.equal(mention?.prefix, "@conceptframe");
  assert.deepEqual(
    mention?.items.map((item) => [item.value, item.trigger]),
    [["@concept.frame.ts", "@"]],
  );

  const slash = await provider.getSuggestions(["/"], 0, 1, { signal });
  assert.equal(slash?.items[0]?.value, "/help");
  assert.ok(delegated >= 1);
});

test("mention contexts merge base rows such as agent mentions", async () => {
  const base: AutocompleteProvider = {
    getSuggestions(lines, cursorLine, cursorCol) {
      const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
      const match = /@(?:"[^"]*|[^\s@]*)$/u.exec(before);
      if (!match) return Promise.resolve(null);
      return Promise.resolve({
        prefix: match[0],
        items: [{ value: "@reviewer", label: "reviewer agent", description: "agent" }],
      });
    },
    applyCompletion(lines, cursorLine, cursorCol) {
      return { lines, cursorLine, cursorCol };
    },
  };
  const cache = new IgnoreAwareFileCache("/repo", 1_000, () =>
    Promise.resolve(["concept.frame.ts", "notes.md"]),
  );
  const provider = new FuzzyFileMentionProvider(base, cache, () => true);
  const signal = new AbortController().signal;
  const suggestions = await provider.getSuggestions(["ask @conceptframe"], 0, 18, { signal });
  assert.equal(suggestions?.prefix, "@conceptframe");
  assert.deepEqual(
    suggestions?.items.map((item) => item.value),
    ["@reviewer", "@concept.frame.ts"],
  );
});

test("mention extraction and completion preserve surrounding multiline text", () => {
  const lines = ["before", "open (@srcconc) after", "after"];
  const cursorCol = "open (@srcconc".length;
  assert.deepEqual(extractFileMention(lines, 1, cursorCol), {
    prefix: "@srcconc",
    query: "srcconc",
    quoted: false,
  });
  assert.deepEqual(applyFileMention(lines, 1, cursorCol, "@src/concept.ts", "@srcconc"), {
    lines: ["before", "open (@src/concept.ts ) after", "after"],
    cursorLine: 1,
    cursorCol: "open (@src/concept.ts ".length,
  });
});

test("feature setting is off by default and requires literal true", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "fuzzy-mention-setting-"));
  try {
    assert.equal(await fuzzyFileMentionsEnabled(agentDir), false);
    writeFileSync(join(agentDir, "settings.json"), '{"fuzzyFileMentions":false}\n');
    assert.equal(await fuzzyFileMentionsEnabled(agentDir), false);
    writeFileSync(join(agentDir, "settings.json"), '{"fuzzyFileMentions":true}\n');
    assert.equal(await fuzzyFileMentionsEnabled(agentDir), true);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("project setting wins over the agent profile when present", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "fuzzy-mention-agent-"));
  const projectDir = mkdtempSync(join(tmpdir(), "fuzzy-mention-project-"));
  try {
    writeFileSync(join(agentDir, "settings.json"), '{"fuzzyFileMentions":true}\n');
    assert.equal(await fuzzyFileMentionsEnabled(agentDir, projectDir), true);
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "settings.json"), '{"fuzzyFileMentions":false}\n');
    assert.equal(await fuzzyFileMentionsEnabled(agentDir, projectDir), false);
    writeFileSync(join(projectDir, ".pi", "settings.json"), '{"fuzzyFileMentions":true}\n');
    writeFileSync(join(agentDir, "settings.json"), '{"fuzzyFileMentions":false}\n');
    assert.equal(await fuzzyFileMentionsEnabled(agentDir, projectDir), true);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("quoted @ mentions extract and complete whitespace paths", () => {
  const lines = ['see @"docs/design n done'];
  const cursorCol = 'see @"docs/design n'.length;
  assert.deepEqual(extractFileMention(lines, 0, cursorCol), {
    prefix: '@"docs/design n',
    query: "docs/design n",
    quoted: true,
  });
  assert.equal(mentionValue("docs/design notes.md"), '@"docs/design notes.md"');
  const inserted = applyFileMention(
    lines,
    0,
    cursorCol,
    mentionValue("docs/design notes.md"),
    '@"docs/design n',
  );
  assert.equal(inserted.lines[0], 'see @"docs/design notes.md"  done');
});

test("mention values protect command-like paths the way Pi file completion does", () => {
  assert.equal(mentionValue("@types/node/index.d.ts"), "@@types/node/index.d.ts");
  assert.equal(mentionValue("!date"), "@./!date");
  assert.equal(mentionValue("/export"), '@"/export"');
  assert.equal(mentionValue("src/a.ts", { quoted: true }), '@"src/a.ts"');
  assert.equal(mentionValue("docs/설계，노트.md"), '@"docs/설계，노트.md"');
});

const EDITOR_THEME = {
  borderColor: (text: string) => text,
  selectList: {
    selectedPrefix: (text: string) => text,
    selectedText: (text: string) => text,
    description: (text: string) => text,
    scrollInfo: (text: string) => text,
    noMatch: (text: string) => text,
  },
};

async function acceptFirstMention(paths: string[], text: string, base?: AutocompleteProvider) {
  const editor = new Editor(makeTui(), EDITOR_THEME);
  editor.focused = true;
  const cache = new IgnoreAwareFileCache("/repo", 1_000, () => Promise.resolve(paths));
  editor.setAutocompleteProvider(
    new FuzzyFileMentionProvider(base ?? slashOnlyBase(), cache, () => true),
  );
  editor.setText(text.slice(0, -1));
  editor.handleInput(text.slice(-1));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(editor.isShowingAutocomplete(), true);
  editor.handleInput("\r");
  return editor.getText();
}

test("Pi Editor inserts fuzzy mentions as plain paths without the @ trigger", async () => {
  assert.equal(
    await acceptFirstMention(["concept.frame.ts"], "see @conceptframe"),
    "see concept.frame.ts ",
  );
  assert.equal(
    await acceptFirstMention(["@types/node/index.d.ts"], "see @typesnodeindex"),
    "see @types/node/index.d.ts ",
  );
  assert.equal(
    await acceptFirstMention(["docs/design notes.md"], "see @designnotes"),
    'see "docs/design notes.md" ',
  );
  assert.equal(await acceptFirstMention(["!date"], "@date"), "./!date ");
});

test("fuzzy mentions drop paths Pi file completion already offers", async () => {
  const base: AutocompleteProvider = {
    getSuggestions: () =>
      Promise.resolve({
        prefix: "@notes",
        items: [
          { value: "@notes.md", label: "notes.md", description: "notes.md", trigger: "@" },
          { value: "@./src/notes.ts", label: "notes.ts", trigger: "@" },
          { value: "@notes-agent", label: "notes agent", description: "agent" },
        ],
      }),
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  };
  const cache = new IgnoreAwareFileCache("/repo", 1_000, () =>
    Promise.resolve(["notes.md", "src/notes.ts", "docs/notes-archive.md"]),
  );
  const provider = new FuzzyFileMentionProvider(base, cache, () => true);
  const suggestions = await provider.getSuggestions(["@notes"], 0, 6, {
    signal: new AbortController().signal,
  });
  assert.equal(suggestions?.prefix, "@notes");
  assert.deepEqual(
    suggestions?.items.map((item) => [item.value, item.trigger]),
    [
      ["@notes.md", "@"],
      ["@./src/notes.ts", "@"],
      ["@notes-agent", undefined],
      ["@docs/notes-archive.md", "@"],
    ],
  );
});
