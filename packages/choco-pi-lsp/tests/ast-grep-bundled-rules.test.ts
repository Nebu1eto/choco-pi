import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import yaml from "../clients/deps/js-yaml.ts";
import { evaluateAstGrepRules, loadSg } from "../clients/dispatch/runners/ast-grep-napi.ts";
import { nativeRuleConfig } from "../clients/dispatch/runners/native-rule-config.ts";
import { loadYamlRulesUncached } from "../clients/dispatch/runners/yaml-rule-parser.ts";
import { resolveAstGrepNativeExe } from "../clients/lsp/wait-policy/index.ts";
import { resolvePackagePath } from "../clients/package-root.ts";
import {
  _resetBaselineSgconfigForTests,
  getAstGrepRuleSourcesAsync,
  resolveBaselineSgconfigAsync,
} from "../clients/sgconfig.ts";

const packageRoot = resolvePackagePath(import.meta.url);
const astGrepRulesRoot = path.join(packageRoot, "rules", "ast-grep-rules");
const bundledRuleDirs = [
  path.join(astGrepRulesRoot, "rules"),
  path.join(astGrepRulesRoot, "rules-disabled"),
  path.join(astGrepRulesRoot, "coderabbit", "rules"),
];
const RULE_CONFIG_KEYS = new Set([
  "id",
  "language",
  "rule",
  "constraints",
  "utils",
  "transform",
  "fix",
  "rewriters",
  "message",
  "note",
  "severity",
  "labels",
  "files",
  "ignores",
  "url",
  "metadata",
]);
const isRuleDocument = compile(obj({ id: opt(str()) }, { open: true })).check;
const isCliFindings = compile(arr(obj({ ruleId: str() }, { open: true }))).check;

interface RuleDocumentHeader {
  id?: string;
}

async function listYamlFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return listYamlFiles(full);
      return /\.ya?ml$/i.test(entry.name) ? [full] : [];
    }),
  );
  return nested.flat();
}

async function readRuleDocuments(file: string): Promise<RuleDocumentHeader[]> {
  const documents: RuleDocumentHeader[] = [];
  for (const document of yaml.loadAll(await fs.readFile(file, "utf8"))) {
    if (document === null || document === undefined) continue;
    assert.ok(isRuleDocument(document), `${file} holds a non-mapping YAML document`);
    documents.push(document);
  }
  return documents;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: Error;
}

function runCli(command: string, args: string[], cwd: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (spawnError) => {
      resolve({ code: null, stdout, stderr, spawnError });
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function resolveAstGrepCli(): Promise<string | undefined> {
  for (const candidate of [resolveAstGrepNativeExe(), "ast-grep"]) {
    if (!candidate) continue;
    const probe = await runCli(candidate, ["--version"], packageRoot);
    if (!probe.spawnError && probe.code === 0) return candidate;
  }
  return undefined;
}

async function parseProbe(language: "TypeScript" | "Tsx" | "JavaScript", source: string) {
  const sgModule = await loadSg();
  assert.ok(sgModule, "@ast-grep/napi failed to load");
  return sgModule.parse(sgModule.Lang[language], source).root();
}

test("bundled ast-grep rule documents use only rule-config top-level keys", async () => {
  for (const dir of bundledRuleDirs) {
    for (const file of await listYamlFiles(dir)) {
      for (const document of await readRuleDocuments(file)) {
        const unknownKeys = Object.keys(document).filter((key) => !RULE_CONFIG_KEYS.has(key));
        assert.deepEqual(unknownKeys, [], `${path.relative(packageRoot, file)} top-level keys`);
      }
    }
  }
});

async function bundledRuleIds(dir: string): Promise<string[]> {
  const ids: string[] = [];
  for (const file of await listYamlFiles(dir)) {
    const documents = await readRuleDocuments(file);
    ids.push(...documents.flatMap((document) => (document.id === undefined ? [] : [document.id])));
  }
  return ids;
}

test("the runner rule loader keeps every bundled rule document", async () => {
  const sources = await getAstGrepRuleSourcesAsync(packageRoot);
  assert.ok(sources.length > 0);
  for (const source of sources) {
    assert.equal(source.origin, "bundled");
    const expectedIds = await bundledRuleIds(source.dir);
    const loadedIds = (await loadYamlRulesUncached(source.dir)).map((rule) => rule.id);
    assert.deepEqual([...loadedIds].sort(), [...expectedIds].sort(), source.dir);
  }
});

test("@ast-grep/napi accepts every bundled JS and TS rule through the runner path", async () => {
  const rejections: string[] = [];
  const probes = [
    { file: "probe.tsx", language: "Tsx" },
    { file: "probe.js", language: "JavaScript" },
  ] as const;
  for (const probe of probes) {
    const filePath = path.join(packageRoot, "src", probe.file);
    const rootNode = await parseProbe(probe.language, "");
    await evaluateAstGrepRules(filePath, rootNode, packageRoot, undefined, {
      projectRoot: packageRoot,
      unsupportedLanguageLog: new Set<string>(),
      log: (message) => {
        if (message.includes("rejected by native engine")) rejections.push(message);
      },
    });
  }
  assert.deepEqual(rejections, []);
});

test("the native findAll path reports bundled findings, including a normalized rule", async () => {
  const filePath = path.join(packageRoot, "src", "probe.ts");
  const rootNode = await parseProbe(
    "TypeScript",
    "const y = void 0;\n$sceProvider.enabled(false);\n",
  );
  const diagnostics = await evaluateAstGrepRules(filePath, rootNode, packageRoot, undefined, {
    projectRoot: packageRoot,
    unsupportedLanguageLog: new Set<string>(),
  });
  const ruleIds = new Set(diagnostics.map((diagnostic) => diagnostic.rule));
  assert.ok(ruleIds.has("ts-void-zero"), [...ruleIds].join(", "));
  assert.ok(ruleIds.has("detect-angular-sce-disabled-typescript"), [...ruleIds].join(", "));
});

test("the ast-grep CLI scans the materialized bundled baseline", async (t) => {
  const cli = await resolveAstGrepCli();
  if (!cli) {
    t.skip("no ast-grep CLI is installed or resolvable through @ast-grep/cli");
    return;
  }
  _resetBaselineSgconfigForTests();
  const config = await resolveBaselineSgconfigAsync(packageRoot);
  assert.ok(config, "no baseline sgconfig was materialized");
  const mergedDir = config.replace(/\.sgconfig\.yml$/, ".rules");
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "choco-pi-lsp-ast-grep-cli-"));
  try {
    await fs.writeFile(path.join(fixtureDir, "probe.py"), "x = compile(source)\n");
    await fs.writeFile(path.join(fixtureDir, "probe.ts"), "const y = void 0;\n");
    const result = await runCli(
      cli,
      ["scan", "--config", config, "--json=compact", "."],
      fixtureDir,
    );
    assert.equal(result.spawnError, undefined);
    assert.doesNotMatch(result.stderr, /Cannot parse rule|unknown field/);
    const findings: unknown = JSON.parse(result.stdout);
    assert.ok(isCliFindings(findings), result.stderr);
    const ruleIds = new Set(findings.map((finding) => finding.ruleId));
    assert.ok(ruleIds.has("no-compile-call"), [...ruleIds].join(", "));
    assert.ok(ruleIds.has("ts-void-zero"), [...ruleIds].join(", "));
  } finally {
    await fs.rm(fixtureDir, { recursive: true, force: true });
    await fs.rm(config, { force: true });
    await fs.rm(mergedDir, { recursive: true, force: true });
    _resetBaselineSgconfigForTests();
  }
});

test("native rule gate keeps template-strictness rules matching and rejects unknown strictness", async () => {
  const rootNode = await parseProbe("TypeScript", "const value = foo(1);\n");
  const template = nativeRuleConfig({
    id: "template-strictness",
    rule: { pattern: { context: "foo($A)", strictness: "template" } },
  });
  assert.equal(template.kind, "valid");
  if (template.kind === "valid") assert.equal(rootNode.findAll(template.config).length, 1);

  const unknownStrictness = nativeRuleConfig({
    id: "unknown-strictness",
    rule: { pattern: { context: "foo($A)", strictness: "bogus" } },
  });
  assert.equal(unknownStrictness.kind, "invalid");
});
