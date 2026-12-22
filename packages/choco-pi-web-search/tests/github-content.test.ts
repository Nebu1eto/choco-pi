import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtractedContent } from "../extract.ts";

const root = await mkdtemp(join(tmpdir(), "choco-pi-github-content-"));
const binDir = join(root, "bin");
const fixtureRepo = join(root, "fixture");
const clonePath = join(root, "clones");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PATH = binDir;
process.env.FIXTURE_REPO = fixtureRepo;
const originalFetch = globalThis.fetch;
globalThis.fetch = () => Promise.resolve(new Response("not found", { status: 404 }));

await mkdir(binDir, { recursive: true });
await writeFile(
  join(binDir, "gh"),
  [
    "#!/bin/sh",
    'case "$1" in',
    "  --version) exit 0;;",
    '  api) case "$2" in repos/own/huge) echo 999999; exit 0;; repos/own/repo) echo 10; exit 0;; esac; exit 1;;',
    '  repo) case "$3" in */broken) exit 1;; esac; /bin/mkdir -p "$4" && /bin/cp -R "$FIXTURE_REPO/." "$4"; exit 0;;',
    "esac",
    "exit 1",
    "",
  ].join("\n"),
);
await chmod(join(binDir, "gh"), 0o755);
await mkdir(join(fixtureRepo, "src", "nested"), { recursive: true });
await mkdir(join(fixtureRepo, "docs"), { recursive: true });
await mkdir(join(fixtureRepo, "node_modules", "pkg"), { recursive: true });
await writeFile(join(fixtureRepo, "README.md"), "# Fixture readme\n\nHello.\n");
await writeFile(join(fixtureRepo, "src", "index.ts"), "export const answer = 42;\n");
await writeFile(join(fixtureRepo, "src", "nested", "deep.txt"), "deep\n");
await writeFile(join(fixtureRepo, "docs", "guide.md"), "guide\n");
await writeFile(join(fixtureRepo, "node_modules", "pkg", "index.js"), "noise\n");
await writeFile(join(fixtureRepo, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
await writeFile(join(fixtureRepo, "data.bin"), Buffer.from([1, 0, 2, 0, 3]));
await writeFile(join(fixtureRepo, "big.txt"), "x".repeat(100_050));
await writeFile(join(fixtureRepo, "locked.txt"), "secret");
await chmod(join(fixtureRepo, "locked.txt"), 0o000);

const { saveWebSearchConfig } = await import("../config-loader.ts");
await saveWebSearchConfig({ githubClone: { clonePath, maxRepoSizeMB: 100 } });
const { clearCloneCache, createCloneStore, extractGitHub } = await import("../github-extract.ts");
const clones = createCloneStore("github-content");

after(async () => {
  globalThis.fetch = originalFetch;
  await clearCloneCache(clones);
  await chmod(join(fixtureRepo, "locked.txt"), 0o600).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

function normalizePaths(text: string): string {
  return text.replace(/\/[^\s"]*\/[0-9a-f]{64}/g, "<clone>");
}

function normalized(value: ExtractedContent | null): ExtractedContent | null {
  return value ? { ...value, content: normalizePaths(value.content) } : value;
}

test("github extraction renders cloned repositories, directories, and files", async (t) => {
  const urls = [
    "https://github.com/own/repo",
    "https://github.com/own/repo/tree/main/src",
    "https://github.com/own/repo/tree/main",
    "https://github.com/own/repo/tree/main/missing",
    "https://github.com/own/repo/blob/main/src/index.ts",
    "https://github.com/own/repo/blob/main/src",
    "https://github.com/own/repo/blob/main/image.png",
    "https://github.com/own/repo/blob/main/data.bin",
    "https://github.com/own/repo/blob/main/big.txt",
    "https://github.com/own/repo/blob/main/locked.txt",
    "https://github.com/own/repo/blob/main/missing.ts",
    "https://github.com/own/repo/blob/main/%2e%2e/escape",
  ];
  const outcomes = [];
  for (const url of urls) {
    const result = normalized(await extractGitHub(url, clones, undefined, true));
    if (result && url.endsWith("big.txt")) {
      outcomes.push({
        ...result,
        content: String(result.content.length) + " chars, tail: " + result.content.slice(-140),
      });
    } else {
      outcomes.push(result);
    }
  }
  t.assert.snapshot(outcomes);
});

test("github extraction falls back or declines when cloning is not possible", async (t) => {
  const aborted = new AbortController();
  aborted.abort();
  const outcomes = [
    await extractGitHub("https://example.com/own/repo", clones),
    await extractGitHub("https://github.com/own/repo", clones, aborted.signal),
    await extractGitHub("https://github.com/own/broken", clones, undefined, true),
    await extractGitHub("https://github.com/own/huge", clones),
    await extractGitHub(
      "https://github.com/own/repo/blob/0123456789abcdef0123456789abcdef01234567/a.ts",
      clones,
    ),
    normalized(await extractGitHub("https://github.com/own/repo/tree/dev/docs", clones)),
    normalized(await extractGitHub("https://github.com/own/repo/tree/dev/docs", clones)),
  ];
  t.assert.snapshot(outcomes);
  assert.equal(outcomes.length, 7);
});
