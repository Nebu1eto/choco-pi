import assert from "node:assert/strict";
import test from "node:test";
import { decodeNativeDiff, NATIVE_DIFF_NOTIFY_PREFIX } from "../src/acp/native-diff.ts";

type WireFile = { readonly [key: string]: string | number | null };

function message(files: readonly WireFile[], omitted: number | string = 0): string {
  return `${NATIVE_DIFF_NOTIFY_PREFIX}${JSON.stringify({ title: "t", files, skipped: [], omitted })}`;
}

const file = { path: "/repo/a.ts", displayPath: "a.ts", oldText: "a", newText: "b" };

test("the native diff envelope accepts what the wire may omit or null", () => {
  const decoded = decodeNativeDiff(
    message([{ ...file, status: "modified", additions: null, deletions: 2, extra: "x" }], 2.7),
  );
  assert.equal(decoded?.omitted, 2);
  assert.equal(decoded.files[0]?.additions, null);
  assert.equal(decoded.files[0]?.deletions, 2);
  assert.equal(
    decodeNativeDiff(message([{ ...file, oldText: null, status: "added" }]))?.files.length,
    1,
  );
  const renamed = decodeNativeDiff(
    message([{ ...file, status: "renamed", oldPath: "/repo/old.ts" }]),
  );
  assert.equal(renamed?.files[0]?.oldPath, "/repo/old.ts");
});

test("the native diff envelope rejects malformed files and counts", () => {
  const { oldText: _omitted, ...withoutOldText } = file;
  for (const bad of [
    message([withoutOldText]),
    message([{ ...file, path: "relative.ts" }]),
    message([{ ...file, additions: 1.5 }]),
    message([{ ...file, deletions: -1 }]),
    message([{ ...file, status: "moved" }]),
    message([{ ...file, status: "modified", oldPath: "/repo/old.ts" }]),
    message([{ ...file, status: "renamed", oldPath: "old.ts" }]),
    message([file], -1),
    message([file], "1"),
  ]) {
    assert.equal(decodeNativeDiff(bad), undefined, bad);
  }
});
