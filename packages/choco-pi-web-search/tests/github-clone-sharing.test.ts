import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "choco-pi-clone-sharing-"));
const binDir = join(root, "bin");
const agentDir = join(root, "agent");
const log = join(root, "log");
const release = join(root, "release");
const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, path: process.env.PATH };
await mkdir(binDir);
await mkdir(agentDir);
await writeFile(log, "");
await writeFile(
  join(agentDir, "settings.json"),
  JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath: join(root, "repos") } } } }),
);
await writeFile(
  join(binDir, "gh"),
  `#!/bin/sh
case "$1 $2" in
"--version ") exit 0 ;;
"repo clone")
  trap 'sleep 0.2; echo stopped >> "${log}"; exit 1' TERM
  mkdir "$4" || exit 1
  echo started >> "${log}"
  while [ ! -e "${release}" ]; do [ -e "${log}" ] || exit 1; sleep 0.02; done
  echo fixture > "$4/README.md"
  echo cloned >> "${log}"
  exit 0 ;;
esac
exit 1
`,
  { mode: 0o755 },
);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PATH = `${binDir}${delimiter}${previous.path ?? ""}`;
const { clearCloneCache, createCloneStore, extractGitHub } = await import("../github-extract.ts");

after(async () => {
  if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
  process.env.PATH = previous.path;
  await rm(root, { recursive: true, force: true });
});

const steps = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);

async function reaches(expected: readonly string[]): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if ((await steps()).join() === expected.join()) return;
    await delay(20);
  }
  assert.deepEqual(await steps(), expected);
}

test(
  "a shared clone ends only when its last caller cancels, and a later caller gets a new one",
  { skip: process.platform === "win32" },
  async () => {
    const store = createCloneStore("sharing");
    const fetchRepo = (signal?: AbortSignal) =>
      extractGitHub("https://github.com/owner/repo", store, signal, true);
    const [first, second, third] = [
      new AbortController(),
      new AbortController(),
      new AbortController(),
    ];

    const starter = fetchRepo(first.signal);
    await reaches(["started"]);
    const joined = fetchRepo(second.signal);
    first.abort();
    assert.equal(await starter, null);
    const survivor = fetchRepo(third.signal);
    second.abort();
    assert.equal(await joined, null);
    assert.deepEqual(await steps(), ["started"]);

    third.abort();
    const later = fetchRepo();
    assert.equal(await survivor, null);
    await reaches(["started", "stopped", "started"]);
    const last = fetchRepo(new AbortController().signal);
    await writeFile(release, "");
    for (const result of await Promise.all([later, last]))
      assert.match(result?.content ?? "", /^Repository cloned to: /);
    assert.deepEqual(await steps(), ["started", "stopped", "started", "cloned"]);

    const late = new AbortController();
    assert.match((await fetchRepo(late.signal))?.content ?? "", /^Repository cloned to: /);
    late.abort();
    assert.match((await fetchRepo())?.content ?? "", /^Repository cloned to: /);
    await clearCloneCache(store);
  },
);
