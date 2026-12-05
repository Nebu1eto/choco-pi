import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getAutofixPolicyForFile,
  getLinterPolicyForFile,
  getSpotlessKotlinFormatter,
  getSpotlessKotlinFormatterAsync,
  hasEslintConfig,
  hasEslintConfigAsync,
  hasKtfmtConfig,
  hasKtfmtConfigAsync,
  hasMypyConfig,
  hasMypyConfigAsync,
  hasSqlfluffConfig,
  hasSqlfluffConfigAsync,
  hasYamllintConfig,
  hasYamllintConfigAsync,
} from "../clients/tool-policy.ts";

async function withProject(
  files: Record<string, string>,
  run: (root: string) => void | Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lsp-tool-policy-"));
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

test("JS and TS linting prefers the configured runner and falls back to oxlint then biome", () => {
  assert.deepEqual(getLinterPolicyForFile("src/a.tsx"), {
    runnerNames: ["eslint", "oxlint", "biome-check-json"],
    preferredRunners: ["oxlint", "biome-check-json"],
    defaultRunner: "oxlint",
    defaultWhenUnconfigured: true,
    gate: "smart-default",
  });
  assert.deepEqual(getLinterPolicyForFile("a.MJS", { hasEslintConfig: true }), {
    runnerNames: ["eslint", "oxlint", "biome-check-json"],
    preferredRunners: ["eslint"],
    defaultRunner: "eslint",
    defaultWhenUnconfigured: false,
    gate: "config-first",
  });
});

test("linter gates follow project configuration per language", () => {
  assert.deepEqual(getLinterPolicyForFile("a.py", { hasMypyConfig: true }), {
    runnerNames: ["ruff-lint", "mypy"],
    preferredRunners: ["ruff-lint", "mypy"],
    defaultRunner: "ruff-lint",
    defaultWhenUnconfigured: true,
    gate: "mixed",
  });
  assert.equal(getLinterPolicyForFile("a.kt", { hasKtfmtConfig: true })?.gate, "config-first");
  assert.deepEqual(getLinterPolicyForFile("a.kt", { hasDetektConfig: true })?.preferredRunners, [
    "ktlint",
    "detekt",
  ]);
  assert.equal(getLinterPolicyForFile("a.kt", { hasDetektConfig: true })?.gate, "mixed");
  assert.deepEqual(getLinterPolicyForFile("a.go")?.preferredRunners, []);
  assert.deepEqual(getLinterPolicyForFile("a.php", { hasPhpstanConfig: true })?.preferredRunners, [
    "phpstan",
  ]);
  assert.equal(getLinterPolicyForFile("a.tf", { hasTflintConfig: true })?.gate, "config-first");
  assert.equal(getLinterPolicyForFile("a.sql")?.defaultWhenUnconfigured, false);
});

test("linter selection also matches Dockerfile and Terragrunt file names", () => {
  assert.equal(getLinterPolicyForFile("ops/Dockerfile")?.defaultRunner, "hadolint");
  assert.equal(getLinterPolicyForFile("live/terragrunt.hcl")?.defaultRunner, "terragrunt");
  assert.equal(getLinterPolicyForFile("notes.txt"), undefined);
});

test("autofix policy picks one safe tool per language", () => {
  assert.deepEqual(getAutofixPolicyForFile("a.ts"), {
    toolNames: ["eslint", "oxlint", "biome"],
    preferredTools: ["biome"],
    defaultTool: "biome",
    defaultWhenUnconfigured: true,
    gate: "smart-default",
    safe: true,
    scope: "cargo-project",
  });
  assert.equal(getAutofixPolicyForFile("a.ts", { hasOxlintConfig: true })?.gate, "smart-default");
  assert.equal(getAutofixPolicyForFile("a.json"), undefined);
  assert.equal(getAutofixPolicyForFile("a.json", { hasBiomeConfig: true })?.gate, "config-first");
  assert.deepEqual(getAutofixPolicyForFile("a.kt", { hasKtfmtConfig: true })?.toolNames, [
    "ktfmt",
    "detekt",
    "ktlint",
  ]);
  assert.deepEqual(getAutofixPolicyForFile("a.kt", { hasDetektConfig: true })?.toolNames, [
    "detekt",
    "ktlint",
  ]);
  assert.equal(getAutofixPolicyForFile("a.kt")?.defaultWhenUnconfigured, true);
  assert.equal(getAutofixPolicyForFile("a.dart")?.scope, "dart-project");
  assert.equal(getAutofixPolicyForFile("a.yaml"), undefined);
});

test("sectioned config files count only when they declare the tool", async () => {
  await withProject(
    { "pyproject.toml": "[tool.black]\n", "setup.cfg": "[mypy]\n" },
    async (root) => {
      assert.equal(hasSqlfluffConfig(root), false);
      assert.equal(hasMypyConfig(root), true);
      assert.equal(hasYamllintConfig(root), false);
      assert.equal(await hasSqlfluffConfigAsync(root), false);
      assert.equal(await hasMypyConfigAsync(root), true);
      assert.equal(await hasYamllintConfigAsync(root), false);
    },
  );
  await withProject({ "requirements.txt": "SQLFluff==3\nyamllint\n" }, async (root) => {
    assert.equal(hasSqlfluffConfig(root), true);
    assert.equal(hasYamllintConfig(root), true);
    assert.equal(await hasSqlfluffConfigAsync(root), true);
    assert.equal(await hasYamllintConfigAsync(root), true);
  });
});

test("eslint config is found in files or the package.json eslintConfig field", async () => {
  await withProject(
    { "package.json": JSON.stringify({ eslintConfig: { root: true } }) },
    async (root) => {
      assert.equal(hasEslintConfig(path.join(root, "src")), true);
      assert.equal(await hasEslintConfigAsync(path.join(root, "src")), true);
    },
  );
  await withProject({ "package.json": "{ not json" }, async (root) => {
    assert.equal(hasEslintConfig(root), false);
    assert.equal(await hasEslintConfigAsync(root), false);
  });
});

test("spotless kotlin blocks decide the formatter, ignoring comments and strings", async () => {
  const gradle = [
    "// spotless { kotlin { ktlint() } }",
    'val note = "spotless { kotlin { ktlint() } }"',
    "spotless {",
    "  kotlin {",
    "    /* ktlint() */ ktfmt()",
    "  }",
    "}",
  ].join("\n");
  await withProject({ "build.gradle.kts": gradle }, async (root) => {
    assert.equal(getSpotlessKotlinFormatter(root), "ktfmt");
    assert.equal(hasKtfmtConfig(root), true);
    assert.equal(await getSpotlessKotlinFormatterAsync(root), "ktfmt");
    assert.equal(await hasKtfmtConfigAsync(root), true);
  });
});
