import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AstGrepClient } from "../clients/ast-grep-client.ts";
import { fileHasWasmMagicAsync } from "../clients/grammar-source.ts";
import { persistPiLensGlobalConfigKeyAsync } from "../clients/lsp-config.ts";
import { resolvePackagePath } from "../clients/package-root.ts";
import { detectProjectConventionsAsync } from "../clients/project-conventions.ts";
import { scanProjectRulesAsync } from "../clients/rules-scanner.ts";
import {
  _resetBaselineSgconfigForTests,
  resolveBaselineSgconfig,
  resolveBaselineSgconfigAsync,
} from "../clients/sgconfig.ts";
import { regexStructuralSearch } from "../clients/tree-sitter/query-search.ts";

async function withTree(
  files: Record<string, string>,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-tooling-async-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("concurrent async baseline loads resolve to the config the sync cache reuses", async () => {
  _resetBaselineSgconfigForTests();
  const packageRoot = resolvePackagePath(import.meta.url);
  const [first, second] = await Promise.all([
    resolveBaselineSgconfigAsync(packageRoot),
    resolveBaselineSgconfigAsync(packageRoot),
  ]);
  assert.ok(first);
  assert.equal(second, first);
  const mergedDir = first.replace(/\.sgconfig\.yml$/, ".rules");
  assert.match(await readFile(first, "utf8"), /^ruleDirs:\n {2}- ".+\.rules"\n$/);
  assert.ok((await readdir(mergedDir)).some((name) => name.endsWith(".yml")));
  assert.equal(resolveBaselineSgconfig(packageRoot), first);
  _resetBaselineSgconfigForTests();
});

test("project conventions are detected from manifests, config files and directories", async () => {
  await withTree(
    {
      "package.json": JSON.stringify({ dependencies: { next: "15", "react-dom": "19" } }),
      "next.config.mjs": "export default {};\n",
      "pages/index.tsx": "",
      "src/app/page.tsx": "",
      "AGENTS.md": "one\ntwo\nthree",
    },
    async (root) => {
      assert.deepEqual(await detectProjectConventionsAsync(root), {
        frameworks: [
          {
            id: "react",
            confidence: "high",
            signals: ["package.json:dependencies.react-dom"],
          },
          {
            id: "next",
            confidence: "high",
            signals: ["package.json:dependencies.next", "next.config.mjs", "pages/", "src/app/"],
          },
        ],
        testRunners: [],
        buildTools: ["next"],
        agentDocs: [{ filePath: "AGENTS.md", lineCount: 3 }],
      });
      assert.deepEqual(await detectProjectConventionsAsync(path.join(root, "missing")), {
        frameworks: [],
        testRunners: [],
        buildTools: [],
        agentDocs: [],
      });
    },
  );
});

test("project rules include nested markdown in rule directories and root rule files", async () => {
  await withTree(
    {
      ".claude/rules/a.md": "",
      ".claude/rules/nested/b.md": "",
      ".claude/rules/skip.txt": "",
      "AGENTS.md": "",
    },
    async (root) => {
      const result = await scanProjectRulesAsync(root);
      assert.equal(result.hasCustomRules, true);
      const labels = result.rules.map((rule) => `${rule.source}:${rule.relativePath}`);
      assert.deepEqual(
        labels.sort((a, b) => a.localeCompare(b)),
        [
          ".claude/rules:.claude/rules/a.md",
          ".claude/rules:.claude/rules/nested/b.md",
          "root:AGENTS.md",
        ],
      );
    },
  );
});

test("rule descriptions load once from the configured rule directory", async () => {
  await withTree(
    {
      "rules/no-thing.yml": 'id: no-thing\nmessage: "Avoid thing"\nseverity: warning\n',
    },
    async (root) => {
      const client = new AstGrepClient(root);
      const [description, again] = await Promise.all([
        client.getRuleDescription("no-thing"),
        client.getRuleDescription("no-thing"),
      ]);
      assert.deepEqual(description, {
        id: "no-thing",
        message: "Avoid thing",
        severity: "warning",
      });
      assert.equal(again, description);
      assert.equal(await client.getRuleDescription("absent"), undefined);
    },
  );
});

test("wasm magic is read from the file head", async () => {
  await withTree({ "page.wasm": "<!doctype html>" }, async (root) => {
    const wasmPath = path.join(root, "grammar.wasm");
    await writeFile(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01]));
    assert.equal(await fileHasWasmMagicAsync(wasmPath), true);
    assert.equal(await fileHasWasmMagicAsync(path.join(root, "page.wasm")), false);
    assert.equal(await fileHasWasmMagicAsync(path.join(root, "missing.wasm")), false);
  });
});

test("persisting a global config key keeps unrelated settings", async () => {
  await withTree(
    { "config.json": JSON.stringify({ widget: { visible: false } }) },
    async (root) => {
      const configPath = path.join(root, "config.json");
      assert.equal(await persistPiLensGlobalConfigKeyAsync("lsp.enabled", true, configPath), true);
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
        widget: { visible: false },
        lsp: { enabled: true },
      });
    },
  );
});

test("regex structural search stops at the result limit across files", async () => {
  await withTree({ "a.ts": "foo(1)\nfoo(2)\n", "b.ts": "foo(3)\n" }, async (root) => {
    const files = [path.join(root, "a.ts"), path.join(root, "missing.ts"), path.join(root, "b.ts")];
    const matches = await regexStructuralSearch("foo($X)", files, { maxResults: 3 });
    assert.equal(matches.length, 3);
    assert.equal(matches[2].file, path.join(root, "b.ts"));
  });
});
