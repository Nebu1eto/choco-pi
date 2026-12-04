import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { arr, compile, map, obj, opt, str } from "@earendil-works/pi-schema";
import { load } from "../clients/deps/js-yaml.ts";
import { TreeSitterClient } from "../clients/tree-sitter-client.ts";
import {
  TreeSitterQueryLoader,
  type TreeSitterQuery,
} from "../clients/tree-sitter-query-loader.ts";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = path.join(
  packageRoot,
  "tests",
  "fixtures",
  "tree-sitter-post-filter-examples.json",
);

const ExpectedMatchesSchema = map(
  obj({ post_filter: str(), bad: opt(arr(str())), good: opt(arr(str())) }),
);
const isExpectedMatches = compile(ExpectedMatchesSchema).check;

const RuleExamplesSchema = obj(
  { examples: opt(obj({ bad: opt(str()), good: opt(str()) }, { open: true })) },
  { open: true },
);
const isRuleExamples = compile(RuleExamplesSchema).check;

type ExampleKind = "bad" | "good";

interface ExampleRun {
  rule: TreeSitterQuery;
  languageId: string;
  kind: ExampleKind;
  source: string;
}

async function loadExpectedMatches(): Promise<
  Record<string, { post_filter: string; bad?: string[]; good?: string[] }>
> {
  const parsed: unknown = JSON.parse(await readFile(fixturePath, "utf8"));
  assert.ok(isExpectedMatches(parsed));
  return parsed;
}

async function ruleExamples(rule: TreeSitterQuery): Promise<Partial<Record<ExampleKind, string>>> {
  const document: unknown = load(await readFile(rule.filePath, "utf8"));
  assert.ok(isRuleExamples(document), rule.filePath);
  return document.examples ?? {};
}

async function matchPositions(client: TreeSitterClient, run: ExampleRun): Promise<string[]> {
  const file = path.join(
    packageRoot,
    "post-filter-examples",
    run.languageId,
    `${run.rule.id}-${run.kind}`,
  );
  const matches = await client.runQueryOnFile(run.rule, file, run.languageId, {}, run.source);
  return matches.map((match) => `${match.line}:${match.column}`);
}

test("post-filtered rules keep matching their documented examples at the recorded positions", async () => {
  const expected = await loadExpectedMatches();
  const queries = await new TreeSitterQueryLoader().loadQueries(packageRoot);
  const client = new TreeSitterClient();
  assert.equal(await client.init(), true);

  const checked: string[] = [];
  for (const [key, recorded] of Object.entries(expected)) {
    const [languageId, ruleId] = key.split("/");
    const rule = (queries.get(languageId) ?? []).find((candidate) => candidate.id === ruleId);
    assert.ok(rule, key);
    assert.equal(rule.post_filter, recorded.post_filter, key);
    const examples = await ruleExamples(rule);
    for (const kind of ["bad", "good"] as const) {
      const source = examples[kind];
      if (source === undefined) continue;
      const positions = await matchPositions(client, { rule, languageId, kind, source });
      assert.deepEqual(positions, recorded[kind], `${key} ${kind}`);
      checked.push(`${key} ${kind}`);
    }
  }
  assert.ok(checked.length > 100, `only ${checked.length} examples checked`);
});
