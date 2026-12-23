import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = path.join(ROOT, "bin", "choco-pi");
const PLUGIN = path.join(ROOT, "packages", "choco-pi-roam");

type Outcome = { code: number; stdout: string; stderr: string };

async function fakeRoam(t: test.TestContext, version: string, sources: string) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-roam-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const calls = path.join(directory, "calls");
  await mkdir(bin);
  await writeFile(calls, "");
  await writeFile(
    path.join(bin, "pi-roam"),
    `#!/bin/sh
printf '%s\\n' "$*" >>'${calls}'
case "$*" in
  --version) echo '${version}' ;;
  *'plugin sources --json') printf '%s\\n' '${sources}' ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (...args: string[]): Promise<Outcome> =>
    new Promise((resolve) => {
      execFile(
        LAUNCHER,
        ["self", "roam", ...args],
        {
          env: {
            ...process.env,
            CHOCO_PI_HOME: path.join(directory, "home"),
            PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          },
        },
        (error, stdout, stderr) => {
          resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr });
        },
      );
    });
  const recorded = async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean);
  return { run, recorded };
}

test("self roam install and remove hand this checkout's plugin to pi-roam", async (t) => {
  const roam = await fakeRoam(t, "1.11.4", '{"v":1,"sources":[]}');
  assert.equal((await roam.run("install", "--pi", "work")).code, 0);
  assert.equal((await roam.run("remove", "--pi", "work")).code, 0);
  assert.deepEqual(await roam.recorded(), [
    "--version",
    `--pi work plugin install ${PLUGIN} --yes`,
    `--pi work plugin remove ${PLUGIN}`,
  ]);
});

test("self roam install refuses an unsupported Pi Roam, and remove still works on it", async (t) => {
  const roam = await fakeRoam(t, "1.12.0", '{"v":1,"sources":[]}');
  const refused = await roam.run("install");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /supports Pi Roam ~1\.11\.0, but this Pi runs 1\.12\.0/);
  assert.equal((await roam.run("remove")).code, 0);
  assert.deepEqual(await roam.recorded(), ["--version", `plugin remove ${PLUGIN}`]);
});

test("self roam status reports whether the plugin is a source", async (t) => {
  const listed = { source: `dir:${PLUGIN}`, label: "~/choco-pi/packages/choco-pi-roam" };
  const sources = JSON.stringify({ v: 1, sources: [listed] });
  const installed = await (await fakeRoam(t, "1.11.0", sources)).run("status");
  assert.match(installed.stdout, /^installed=yes$/m);
  const absent = await (await fakeRoam(t, "1.11.0", '{"v":1,"sources":[]}')).run("status");
  assert.match(absent.stdout, /^installed=no$/m);
  const broken = await (await fakeRoam(t, "1.11.0", "not json")).run("status");
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /printed no JSON/);
});

test("self roam names --pi or --dir, not both", async (t) => {
  const roam = await fakeRoam(t, "1.11.0", "{}");
  assert.equal((await roam.run("status", "--pi", "a", "--dir", "/b")).code, 2);
  assert.deepEqual(await roam.recorded(), []);
});
