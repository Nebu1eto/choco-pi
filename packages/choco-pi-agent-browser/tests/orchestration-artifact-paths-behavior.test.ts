import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  canonicalizeExplicitArtifactDestination,
  getExplicitArtifactDestination,
} from "../extensions/agent-browser/lib/orchestration/browser-run/artifact-paths.ts";

const DESTINATION_CASES: Array<[string[], string | undefined]> = [
  [["screenshot"], undefined],
  [["screenshot", "shot.png"], "shot.png"],
  [["screenshot", "#hero"], undefined],
  [["screenshot", "#hero", "hero.png"], "hero.png"],
  [["screenshot", "--full", "./page"], "./page"],
  [["screenshot", "--screenshot-dir", "dir", "out/page"], "out/page"],
  [["download", "@e1", "file.zip"], "file.zip"],
  [["pdf", "page.pdf"], "page.pdf"],
  [["state", "save", "state.json"], "state.json"],
  [["state", "load", "state.json"], undefined],
  [["diff", "screenshot", "--baseline", "base.png", "-o", "diff.png"], "diff.png"],
  [["diff", "screenshot", "-o"], undefined],
  [["diff", "snapshot", "-o", "x"], undefined],
  [["network", "har", "stop", "trace.har"], "trace.har"],
  [["network", "har", "start", "trace.har"], undefined],
  [["trace", "stop", "trace.zip"], "trace.zip"],
  [["profiler", "stop", "profile.json"], "profile.json"],
  [["trace", "start", "trace.zip"], undefined],
  [["record", "start", "video.webm"], "video.webm"],
  [["record", "restart", "video.webm"], "video.webm"],
  [["record", "stop", "video.webm"], undefined],
  [["open", "https://example.com"], undefined],
  [[], undefined],
];

test("explicit artifact destinations are read from the command-specific token", () => {
  for (const [tokens, expected] of DESTINATION_CASES)
    assert.equal(getExplicitArtifactDestination(tokens), expected, tokens.join(" "));
});

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "piab-artifact-paths-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test("existing artifact destinations canonicalize to their inode identity", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "shot.png"), "png");
    await symlink(join(directory, "shot.png"), join(directory, "alias.png"));
    const identity = await canonicalizeExplicitArtifactDestination(directory, "shot.png", "linux");
    const stats = await stat(join(directory, "shot.png"), { bigint: true });
    assert.equal(identity, "inode:" + String(stats.dev) + ":" + String(stats.ino));
    assert.equal(
      await canonicalizeExplicitArtifactDestination(directory, "alias.png", "linux"),
      identity,
    );
  });
});

test("missing artifact destinations canonicalize through their nearest existing ancestor", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "real"));
    await symlink(join(directory, "real"), join(directory, "link"));
    assert.equal(
      await canonicalizeExplicitArtifactDestination(directory, "link/new/out.png", "linux"),
      join(directory, "real", "new", "out.png"),
    );
    await symlink(join(directory, "missing-target"), join(directory, "dangling"));
    assert.equal(
      await canonicalizeExplicitArtifactDestination(directory, "dangling/out.png", "linux"),
      join(directory, "missing-target", "out.png"),
    );
  });
});

test("symlink loops in artifact destinations are rejected", async () => {
  await withDirectory(async (directory) => {
    await symlink(join(directory, "b"), join(directory, "a"));
    await symlink(join(directory, "a"), join(directory, "b"));
    await assert.rejects(
      canonicalizeExplicitArtifactDestination(directory, "a/out.png", "linux"),
      /Artifact destination contains a symlink loop: /u,
    );
  });
});
