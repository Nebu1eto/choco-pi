import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readGitStatus } from "../extensions/zentui/git.ts";
import { readRuntimeInfo } from "../extensions/zentui/runtime.ts";

async function scratch(t: TestContext): Promise<string> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "zentui-probes-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a marker that exists only between two listings is not remembered", async (t) => {
  const cwd = await scratch(t);
  const marker = path.join(cwd, "go.mod");
  const readdir = fs.readdir.bind(fs);
  const search = process.env.PATH;
  t.after(() => {
    process.env.PATH = search;
  });
  process.env.PATH = cwd;
  t.mock.method(fs, "readdir", async (...args: Parameters<typeof readdir>) => {
    await fs.rm(marker, { force: true });
    const listing = await readdir(...args);
    await fs.writeFile(marker, "module example\n");
    return listing;
  });
  syncBuiltinESMExports();
  try {
    await readRuntimeInfo(cwd);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await fs.rm(marker);

  assert.deepEqual(await readRuntimeInfo(cwd), { kind: "ok", runtime: undefined });
});

test("folder markers match folders and links to folders, not files", async (t) => {
  const cwd = await scratch(t);
  const search = process.env.PATH;
  t.after(() => {
    process.env.PATH = search;
  });
  process.env.PATH = cwd;
  const marker = path.join(cwd, ".terraform");
  const found = async () => {
    const result = await readRuntimeInfo(cwd);
    return result.kind === "ok" ? result.runtime?.name : result.kind;
  };
  await fs.writeFile(marker, "");
  assert.equal(await found(), undefined);
  await fs.rm(marker);
  await fs.symlink(tmpdir(), marker);
  assert.equal(await found(), "terraform");
});

test("a file marker whose link target is missing selects no runtime", async (t) => {
  const cwd = await scratch(t);
  await fs.symlink(path.join(cwd, "missing"), path.join(cwd, "go.mod"));

  assert.deepEqual(await readRuntimeInfo(cwd), { kind: "ok", runtime: undefined });
});

test("an operation that starts while Git paths are resolved is shown", async (t) => {
  const cwd = await scratch(t);
  const bin = path.join(cwd, "bin");
  const search = process.env.PATH ?? "";
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "git"),
    [
      "#!/bin/sh",
      'case "$1 $3" in',
      '"rev-parse BISECT_LOG") sleep 1; : > MERGE_HEAD; echo BISECT_LOG ;;',
      '"rev-parse "*) echo "$3" ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = bin + path.delimiter + search;
  t.after(() => {
    process.env.PATH = search;
  });

  const result = await readGitStatus(cwd);
  assert.equal(result.kind === "ok" && result.status.gitState, "MERGING");
});
