import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setProjectTrustState } from "../clients/project-trust.ts";
import { RUNNERS, TestRunnerClient } from "../clients/test-runner-client.ts";

setProjectTrustState("trusted");

const posixOnly = {
  skip: process.platform === "win32" ? "fake runner is a POSIX shell script" : false,
};

async function projectWithFakeJest(t: TestContext, stdout: string, exitCode: number) {
  const cwd = await mkdtemp(path.join(tmpdir(), "lsp-test-runner-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const binDir = path.join(cwd, "node_modules", ".bin");
  await mkdir(binDir, { recursive: true });
  const reportPath = path.join(cwd, "report.json");
  await writeFile(reportPath, stdout);
  const jest = path.join(binDir, "jest");
  await writeFile(jest, `#!/bin/sh\ncat "${reportPath}"\nexit ${exitCode}\n`);
  await chmod(jest, 0o755);
  const testFile = path.join(cwd, "sum.test.ts");
  await writeFile(testFile, "");
  return { cwd, testFile };
}

function jestReport(location: { line: number; column: number } | null | undefined) {
  return JSON.stringify({
    numPassedTests: 1,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        status: "failed",
        message: "suite failed",
        assertionResults: [
          { status: "passed", title: "adds", duration: 1, failureMessages: [], location },
          {
            status: "failed",
            title: "subtracts",
            duration: null,
            failureMessages: ["Expected 1, received 2"],
            location,
          },
        ],
      },
    ],
  });
}

for (const [label, location] of [
  ["null", null],
  ["omitted", undefined],
  ["present", { line: 7, column: 3 }],
] as const) {
  test(`a Jest failure with ${label} assertion location is reported`, posixOnly, async (t) => {
    const { cwd, testFile } = await projectWithFakeJest(t, jestReport(location), 1);
    const result = await new TestRunnerClient().runTestFileAsync(
      testFile,
      cwd,
      "jest",
      RUNNERS.jest,
    );
    assert.equal(result.passed, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.error, undefined);
    assert.deepEqual(
      result.failures.map((failure) => [failure.name, failure.message, failure.location]),
      [["subtracts", "Expected 1, received 2", location ? "sum.test.ts:7" : undefined]],
    );
  });
}

test(
  "a nonzero Jest exit with unparsable output is reported as a failure",
  posixOnly,
  async (t) => {
    const { cwd, testFile } = await projectWithFakeJest(t, "Test suite failed to run", 1);
    const result = await new TestRunnerClient().runTestFileAsync(
      testFile,
      cwd,
      "jest",
      RUNNERS.jest,
    );
    assert.match(result.error ?? "", /could not parse output; jest exited with 1/);
  },
);

test("a nonzero Jest exit without failed assertions is reported", posixOnly, async (t) => {
  const report = JSON.stringify({ numPassedTests: 0, numFailedTests: 0, testResults: [] });
  const { cwd, testFile } = await projectWithFakeJest(t, report, 1);
  const result = await new TestRunnerClient().runTestFileAsync(testFile, cwd, "jest", RUNNERS.jest);
  assert.equal(result.error, "Runner jest exited with 1");
});

test("a passing Jest run reports no error", posixOnly, async (t) => {
  const report = JSON.stringify({ numPassedTests: 2, numFailedTests: 0, testResults: [] });
  const { cwd, testFile } = await projectWithFakeJest(t, report, 0);
  const result = await new TestRunnerClient().runTestFileAsync(testFile, cwd, "jest", RUNNERS.jest);
  assert.equal(result.passed, 2);
  assert.equal(result.error, undefined);
});
