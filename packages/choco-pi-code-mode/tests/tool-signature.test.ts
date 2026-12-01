import assert from "node:assert/strict";
import test from "node:test";
import { toolCallSignature } from "../src/tools/code-mode/tool-signature.ts";

function schema(names: readonly string[], required: readonly string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    required: [...required],
  };
}

test("compact signatures keep required and leading optional parameters up to six before the ellipsis", () => {
  const search = schema(
    ["pattern", "lang", "paths", "globs", "selector", "context", "strictness", "limit"],
    ["lang"],
  );
  assert.equal(
    toolCallSignature("ast_grep_search", search, true),
    "ast_grep_search({pattern?, lang, paths?, globs?, selector?, context?, …})",
  );
  assert.equal(
    toolCallSignature("ast_grep_search", search),
    "ast_grep_search({pattern?, lang, paths?, globs?, selector?, context?, strictness?, limit?})",
  );

  const late = schema(["a", "b", "c", "d", "e", "f", "g", "h"], ["b", "h"]);
  assert.equal(toolCallSignature("late", late, true), "late({a?, b, c?, d?, e?, h, …})");

  const allRequired = ["a", "b", "c", "d", "e", "f", "g"];
  assert.equal(
    toolCallSignature("wide", schema([...allRequired, "z"], allRequired), true),
    "wide({a, b, c, d, e, f, g, …})",
  );

  const small = schema(["a", "b", "c", "d", "e", "f"], ["a"]);
  assert.equal(toolCallSignature("small", small, true), "small({a, b?, c?, d?, e?, f?})");
});
