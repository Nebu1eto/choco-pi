import assert from "node:assert/strict";
import test from "node:test";
import {
  parseReviewRecord,
  type ReviewComment,
  type ReviewRecord,
} from "../profile/extensions/lib/changes/review-records.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";

const comment: ReviewComment = {
  id: "c1",
  path: "src/value.ts",
  side: "RIGHT",
  line: 3,
  body: "Check this.",
  anchor: { hunkHash: "h", snippetHash: "s", snippet: "const value = 2;", position: 4 },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const record: ReviewRecord = {
  version: 1,
  repoKey: "repo",
  target: { kind: "session-turn", sessionId: "s1", turnIndex: 2 },
  baseSha: "base",
  headSha: "head",
  cursor: { reviewedHunkIds: ["h"], lastHeadSha: "head" },
  comments: [comment],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

type StoredOverrides = {
  readonly comment?: Readonly<Record<string, RuntimeValue>>;
  readonly record?: Readonly<Record<string, RuntimeValue>>;
};

function stored(overrides: StoredOverrides) {
  return { ...record, ...overrides.record, comments: [{ ...comment, ...overrides.comment }] };
}

test("a stored record in the written format is read back unchanged", () => {
  assert.deepEqual(parseReviewRecord(structuredClone(record), "r.json"), record);
});

test("a comment anchor whose position is not an integer rejects the record", () => {
  const anchor = { ...comment.anchor, position: "4" };
  assert.equal(parseReviewRecord(stored({ comment: { anchor } }), "r.json"), undefined);
  assert.equal(
    parseReviewRecord(
      stored({ comment: { anchor: { ...comment.anchor, position: 1.5 } } }),
      "r.json",
    ),
    undefined,
  );
});

test("an unknown stale marker or an unparseable comment date rejects the record", () => {
  assert.equal(parseReviewRecord(stored({ comment: { stale: "maybe" } }), "r.json"), undefined);
  assert.equal(
    parseReviewRecord(stored({ comment: { updatedAt: "yesterday" } }), "r.json"),
    undefined,
  );
});

test("a target outside the known kinds rejects the record", () => {
  const target = { kind: "pr", number: 0 };
  assert.equal(parseReviewRecord(stored({ record: { target } }), "r.json"), undefined);
});

test("a record from a newer format version is refused with its version named", () => {
  assert.throws(
    () => parseReviewRecord({ ...record, version: 2 }, "r.json"),
    /Unsupported review record version in r\.json: 2/,
  );
});
