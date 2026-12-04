import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compile, map, obj, str } from "@earendil-works/pi-schema";
import { Language, Parser, Query } from "web-tree-sitter";
import {
  GRAMMAR_CDN_BASE,
  GRAMMAR_SOURCE_OVERRIDES,
  LANGUAGE_TO_GRAMMAR,
  TREE_SITTER_WASMS_PACKAGE,
  TREE_SITTER_WASMS_VERSION,
  VENDORED_GRAMMARS,
  grammarSourceUrl,
} from "../clients/grammar-source.ts";
import { TreeSitterClient } from "../clients/tree-sitter-client.ts";
import {
  TreeSitterQueryLoader,
  isDisabledQueryFilePath,
  ruleSourceLanguages,
} from "../clients/tree-sitter-query-loader.ts";
import {
  TreeSitterSymbolExtractor,
  getImportQueryLanguages,
  getSymbolQueryLanguages,
} from "../clients/tree-sitter-symbol-extractor.ts";
import type { TreeSitterNode } from "../clients/tree-sitter/shared.ts";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundledDir = path.join(packageRoot, "grammars");
const vendoredDir = path.join(packageRoot, "vendor", "grammars");

const SAMPLES = {
  typescript: { source: "const a: number = 1;", root: "program" },
  tsx: { source: "const a = <b />;", root: "program" },
  javascript: { source: "const a = 1;", root: "program" },
  python: { source: "a = 1", root: "module" },
  rust: { source: "fn a() {}", root: "source_file" },
  go: { source: "package a", root: "source_file" },
  java: { source: "class A {}", root: "program" },
  bash: { source: "echo a", root: "program" },
  css: { source: "a { color: red; }", root: "stylesheet" },
  html: { source: "<p>a</p>", root: "document" },
  json: { source: '{"a": 1}', root: "document" },
  yaml: { source: "a: 1", root: "stream" },
  cue: { source: "a: 1", root: "source_file" },
} satisfies Record<string, { source: string; root: string }>;

const sampleByLanguage = new Map(Object.entries(SAMPLES));

function sampleFor(languageId: string): { source: string; root: string } {
  const sample = sampleByLanguage.get(languageId);
  assert.ok(sample, `no sample for ${languageId}`);
  return sample;
}

const ProvenanceSchema = obj({ npmPackage: str(), version: str(), sha256: str() }, { open: true });
const isProvenance = compile(ProvenanceSchema).check;
const LockSchema = obj(
  {
    package: str(),
    version: str(),
    grammars: map(str()),
    overrides: map(obj({ package: str(), version: str(), url: str() })),
    vendored: map(obj({ sha256: str() }, { open: true })),
  },
  { open: true },
);
const isLock = compile(LockSchema).check;

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function grammarPath(grammarFile: string): Promise<string | undefined> {
  for (const dir of [vendoredDir, bundledDir]) {
    const candidate = path.join(dir, grammarFile);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

async function shippedLanguages(): Promise<Array<{ languageId: string; file: string }>> {
  const shipped: Array<{ languageId: string; file: string }> = [];
  for (const [languageId, grammarFile] of Object.entries(LANGUAGE_TO_GRAMMAR)) {
    const file = await grammarPath(grammarFile);
    if (file) shipped.push({ languageId, file });
  }
  return shipped;
}

function containsError(node: TreeSitterNode): boolean {
  if (node.type === "ERROR") return true;
  return node.children.some((child) => containsError(child));
}

async function sha256(filePath: string): Promise<string> {
  const digest = createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
  return `sha256:${digest}`;
}

test("every shipped grammar loads through the tree-sitter client and parses a sample", async () => {
  const shipped = await shippedLanguages();
  assert.deepEqual(shipped.map(({ languageId }) => languageId).sort(), Object.keys(SAMPLES).sort());

  const client = new TreeSitterClient();
  assert.equal(await client.init(), true);
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-lsp-grammars-"));
  try {
    for (const { languageId } of shipped) {
      const sample = sampleFor(languageId);
      assert.equal(await client.isLanguageSupported(languageId), true, languageId);
      const tree = await client.parseFile(
        path.join(scratch, languageId),
        languageId,
        sample.source,
      );
      assert.ok(tree, languageId);
      assert.equal(tree.rootNode.type, sample.root, languageId);
      assert.equal(containsError(tree.rootNode), false, languageId);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

function queryCompileFailure(language: Language, source: string): string | undefined {
  try {
    new Query(language, source).delete();
    return undefined;
  } catch (error) {
    return String(error);
  }
}

test("every bundled rule and symbol query compiles against its shipped grammar", async () => {
  await Parser.init();
  const loader = new TreeSitterQueryLoader();
  const queries = await loader.loadQueries(packageRoot);
  const client = new TreeSitterClient();
  assert.equal(await client.init(), true);
  const symbolLanguages = new Set(getSymbolQueryLanguages());
  const importLanguages = new Set(getImportQueryLanguages());
  const failures: string[] = [];
  let compiled = 0;

  for (const { languageId, file } of await shippedLanguages()) {
    const language = await Language.load(file);
    const rules = ruleSourceLanguages(languageId).flatMap(
      (languageKey) => queries.get(languageKey) ?? [],
    );
    for (const rule of rules) {
      if (isDisabledQueryFilePath(rule.filePath)) continue;
      const failure = queryCompileFailure(language, rule.query);
      if (failure === undefined) compiled++;
      else failures.push(`${languageId} ${path.relative(packageRoot, rule.filePath)}: ${failure}`);
    }

    if (!symbolLanguages.has(languageId) && !importLanguages.has(languageId)) continue;
    const extractor = new TreeSitterSymbolExtractor(languageId, client);
    assert.equal(await extractor.init(), true, languageId);
    const sampleFile = path.join(packageRoot, `sample-${languageId}`);
    const { source } = sampleFor(languageId);
    const tree = await client.parseFile(sampleFile, languageId, source);
    assert.ok(tree, languageId);
    const coverage = extractor.extract(tree, sampleFile, source).coverage;
    const expectedSymbols = symbolLanguages.has(languageId) ? "complete" : "unavailable";
    assert.equal(coverage?.definitions, expectedSymbols, `${languageId} definitions`);
    assert.equal(coverage?.references, expectedSymbols, `${languageId} references`);
    assert.equal(
      coverage?.imports,
      importLanguages.has(languageId) ? "complete" : "unavailable",
      `${languageId} imports`,
    );
  }

  assert.deepEqual(failures, []);
  assert.ok(compiled > 0);
});

test("the grammar lock pins every shipped file and agrees with the download sources", async () => {
  const lock: unknown = JSON.parse(
    await readFile(path.join(packageRoot, "scripts", "grammars.lock.json"), "utf8"),
  );
  assert.ok(isLock(lock));
  assert.equal(lock.package, TREE_SITTER_WASMS_PACKAGE);
  assert.equal(lock.version, TREE_SITTER_WASMS_VERSION);
  assert.deepEqual(lock.overrides, GRAMMAR_SOURCE_OVERRIDES);

  const overrides = new Map(Object.entries(GRAMMAR_SOURCE_OVERRIDES));
  const vendored = new Set(Object.keys(VENDORED_GRAMMARS));
  for (const grammarFile of new Set(Object.values(LANGUAGE_TO_GRAMMAR))) {
    if (vendored.has(grammarFile)) continue;
    assert.ok(lock.grammars[grammarFile]?.startsWith("sha256:"), grammarFile);
    const expectedUrl = overrides.get(grammarFile)?.url ?? `${GRAMMAR_CDN_BASE}/${grammarFile}`;
    assert.equal(grammarSourceUrl(grammarFile), expectedUrl, grammarFile);
  }

  const bundled = (await readdir(bundledDir)).filter((name) => name.endsWith(".wasm"));
  assert.ok(bundled.length > 0);
  for (const grammarFile of bundled) {
    const actual = await sha256(path.join(bundledDir, grammarFile));
    assert.equal(lock.grammars[grammarFile], actual, grammarFile);
    const provenance: unknown = JSON.parse(
      await readFile(path.join(bundledDir, `${grammarFile}.json`), "utf8"),
    );
    assert.ok(isProvenance(provenance), grammarFile);
    assert.equal(provenance.sha256, actual, grammarFile);
    const source = overrides.get(grammarFile);
    assert.equal(provenance.npmPackage, source?.package ?? TREE_SITTER_WASMS_PACKAGE, grammarFile);
    assert.equal(provenance.version, source?.version ?? TREE_SITTER_WASMS_VERSION, grammarFile);
  }

  for (const grammarFile of vendored) {
    assert.equal(
      lock.vendored[grammarFile]?.sha256,
      await sha256(path.join(vendoredDir, grammarFile)),
      grammarFile,
    );
  }
});
