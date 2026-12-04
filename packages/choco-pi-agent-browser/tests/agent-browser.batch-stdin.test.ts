import assert from "node:assert/strict";
import test from "node:test";

import {
  parseUserBatchStdin,
  parseValidBatchStepEntries,
} from "../extensions/agent-browser/lib/orchestration/batch-stdin.ts";

const NESTING_DEPTH = 50_000;

function batchWithDeeplyNestedToken(): string {
  const nestedToken = `${"[".repeat(NESTING_DEPTH)}${"]".repeat(NESTING_DEPTH)}`;
  return `[["get","title"],["click",${nestedToken}]]`;
}

test("a deeply nested non-string token is reported as that step's invalid token", () => {
  const parsed = parseUserBatchStdin(batchWithDeeplyNestedToken());
  assert.equal(parsed.steps, undefined);
  assert.match(parsed.error ?? "", /^agent_browser batch stdin step 1 token 1 must be a string\./);
});

test("the partial parser keeps valid steps beside a deeply nested invalid step", () => {
  assert.deepEqual(parseValidBatchStepEntries(batchWithDeeplyNestedToken()), [
    { index: 0, step: ["get", "title"] },
  ]);
});

test("invalid steps keep their indexed diagnostics", () => {
  assert.match(
    parseUserBatchStdin('[["get","url"],{"cmd":"get"}]').error ?? "",
    /step 1 must be a non-empty array/,
  );
  assert.match(parseUserBatchStdin('[["get","url"],[]]').error ?? "", /step 1 must not be empty/);
  assert.match(
    parseUserBatchStdin('[["get",{"a":1}]]').error ?? "",
    /step 0 token 1 must be a string/,
  );
  assert.match(
    parseUserBatchStdin('{"steps":[]}').error ?? "",
    /must be a JSON array of command steps/,
  );
  assert.match(parseUserBatchStdin("[[").error ?? "", /could not be parsed as JSON/);
  assert.deepEqual(parseUserBatchStdin('[["get","title"],["get","url"]]').steps, [
    ["get", "title"],
    ["get", "url"],
  ]);
});
