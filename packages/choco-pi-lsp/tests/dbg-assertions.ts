import assert from "node:assert/strict";

export function assertDbgIncludes(lines: readonly string[], expected: readonly string[]): void {
  const missing = expected.filter((line) => !lines.includes(line));
  assert.deepEqual(missing, [], lines.join("\n"));
}
