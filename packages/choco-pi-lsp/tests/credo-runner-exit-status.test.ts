import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDispatchContext, loadDispatchFileInputs } from "../clients/dispatch/dispatcher.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import credoRunner from "../clients/dispatch/runners/credo.ts";
import type { RunnerResult } from "../clients/dispatch/types.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";

setProjectTrustState("trusted");

const CREDO_REPORT = JSON.stringify({
  issues: [
    {
      filename: "lib/app.ex",
      line_no: 3,
      column: 5,
      message: "Modules should have a @moduledoc tag.",
      check: "Credo.Check.Readability.ModuleDoc",
      priority: 12,
    },
  ],
});

function fakeMixScript(stdout: string, exitCode: number): string {
  return [
    "#!/bin/sh",
    'if [ "$2" = "--version" ]; then echo "1.7.0"; exit 0; fi',
    `printf '%s' '${stdout}'`,
    `exit ${exitCode}`,
    "",
  ].join("\n");
}

async function runCredoWithFakeMix(stdout: string, exitCode: number): Promise<RunnerResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "credo-runner-"));
  const originalPath = process.env.PATH;
  try {
    const binDir = path.join(dir, "bin");
    const projectDir = path.join(dir, "project");
    await mkdir(binDir);
    await mkdir(path.join(projectDir, "lib"), { recursive: true });
    const mixPath = path.join(binDir, "mix");
    await writeFile(mixPath, fakeMixScript(stdout, exitCode));
    await chmod(mixPath, 0o755);
    await writeFile(path.join(projectDir, "mix.exs"), "defmodule App.MixProject do\nend\n");
    const filePath = path.join(projectDir, "lib", "app.ex");
    await writeFile(filePath, "defmodule App do\nend\n");
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    const pi = { getFlag: (): boolean => false };
    const inputs = await loadDispatchFileInputs(filePath, projectDir);
    return await credoRunner.run(createDispatchContext(pi, new FactStore(), inputs));
  } finally {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  }
}

const posixOnly = { skip: process.platform === "win32" };

test(
  "credo runner reports findings when the exit status is an issue bitmask above 1",
  posixOnly,
  async () => {
    const result = await runCredoWithFakeMix(CREDO_REPORT, 4);
    assert.equal(result.status, "succeeded");
    assert.equal(result.semantic, "warning");
    assert.deepEqual(
      result.diagnostics.map((d) => [d.rule, d.line]),
      [["Credo.Check.Readability.ModuleDoc", 3]],
    );
  },
);

test("credo runner skips a non-zero exit without parsable JSON output", posixOnly, async () => {
  const result = await runCredoWithFakeMix('** (Mix) The task "credo" could not be found', 1);
  assert.equal(result.status, "skipped");
  assert.deepEqual(result.diagnostics, []);
});
