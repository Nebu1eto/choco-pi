import assert from "node:assert/strict";
import test from "node:test";
import { minimatch } from "../clients/deps/minimatch.ts";

const posixOptions = { dot: true, nocase: false };
const windowsOptions = { dot: true, nocase: true, platform: "win32" } as const;

test("minimatch keeps the glob semantics the lsp call sites depend on", () => {
  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ["src/a/b.ts", "src/**", true],
    ["src", "src/**", false],
    ["deep/x/node_modules/y/z.js", "**/node_modules/**", true],
    ["a/b", "a/**/b", true],
    ["../outside/x.ts", "**", false],
    [".github/workflows/ci.yml", "**/*.yml", true],
    ["src/.hidden/x.ts", "src/**/*.ts", true],
    ["{a,b}.ts", "\\{a,b\\}.ts", true],
    ["a.ts", "\\{a,b\\}.ts", false],
    ["a.ts", "{a,b}.ts", true],
    ["#notes", "\\#notes", true],
    ["!important", "\\!important", true],
    ["src/[id].ts", "src/\\[id\\].ts", true],
  ];
  for (const [candidate, pattern, expected] of cases) {
    assert.equal(
      minimatch(candidate, pattern, posixOptions),
      expected,
      `${candidate} ~ ${pattern}`,
    );
  }
  assert.equal(minimatch(".github/ci.yml", "**/*.yml", { dot: false }), false);
});

test("minimatch matches Windows drive and UNC paths the way the lsp call sites pass them", () => {
  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ["C:/repo/src/a.ts", "C:/repo/**", true],
    ["c:/repo/src/a.ts", "C:/repo/**", true],
    ["C:/Repo/Src/a.ts", "c:/repo/**/*.ts", true],
    ["C:/repo/src/a.ts", "**/src/*.ts", true],
    ["C:/repo/a.ts", "/**", false],
    ["//server/share/a.ts", "//server/share/**", true],
  ];
  for (const [candidate, pattern, expected] of cases) {
    assert.equal(
      minimatch(candidate, pattern, windowsOptions),
      expected,
      `${candidate} ~ ${pattern}`,
    );
  }
});
