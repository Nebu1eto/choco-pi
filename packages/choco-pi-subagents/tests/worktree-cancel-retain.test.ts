import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { formatTaskNotification } from "../src/extension/notification-format.ts";
import {
  cleanupWorktree,
  createWorktree,
  pruneWorktrees,
  setWorktreeIsolationEnabled,
} from "../src/worktree.ts";
import { cleanupProviders, createUsageLimitEnv, harness } from "./usage-limit-fixture.ts";
import { waitFor } from "./wait-for.ts";

const run = promisify(execFile);

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeExecutable(path: string, script: string): Promise<void> {
  await writeFile(path, script);
  await chmod(path, 0o755);
}

async function createRepo(t: TestContext) {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "worktree-retain-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (cwd: string, ...args: string[]) =>
    (
      await run(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
        { cwd },
      )
    ).stdout.trim();
  await git(repo, "init", "-q");
  await writeFile(join(repo, "README.md"), "fixture\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "init");
  return { repo, git };
}

async function dirtyWorktree(t: TestContext) {
  const { repo, git } = await createRepo(t);
  const worktree = await createWorktree(repo, "retain");
  assert.ok(worktree, "worktree created");
  t.after(() => rm(worktree.path, { recursive: true, force: true }));
  await writeFile(join(worktree.path, "partial.txt"), "partial\n");
  return { repo, worktree, git };
}

async function failCommits(repo: string, reason: string): Promise<void> {
  const hooks = join(repo, ".git", "failing-hooks");
  await mkdir(hooks);
  await writeExecutable(
    join(hooks, "prepare-commit-msg"),
    `#!/bin/sh\necho "${reason}" >&2\nexit 1\n`,
  );
  await run("git", ["config", "core.hooksPath", hooks], { cwd: repo });
}

test("retain leaves a dirty worktree untouched", async (t) => {
  const { repo, worktree, git } = await dirtyWorktree(t);
  const headBefore = await git(worktree.path, "rev-parse", "HEAD");
  const countBefore = await git(repo, "rev-list", "--all", "--count");
  const result = await cleanupWorktree(repo, worktree, "task", "retain");
  assert.deepEqual(result, { hasChanges: true, path: worktree.path, retained: true });
  assert.equal(await exists(join(worktree.path, "partial.txt")), true);
  assert.equal(await git(worktree.path, "rev-parse", "HEAD"), headBefore);
  assert.equal(await git(repo, "rev-list", "--all", "--count"), countBefore);
  assert.match(await git(worktree.path, "status", "--porcelain"), /\?\? partial\.txt/);
});

test("settle still commits to a branch and removes the worktree", async (t) => {
  const { repo, worktree } = await dirtyWorktree(t);
  const result = await cleanupWorktree(repo, worktree, "task", "settle");
  assert.equal(result.hasChanges, true);
  assert.equal(result.retained, undefined);
  assert.equal(result.branch, "pi-agent-retain");
  assert.equal(await exists(worktree.path), false);
});

test("a broken commit signer does not stop the work from being saved to a branch", async (t) => {
  const { repo, worktree, git } = await dirtyWorktree(t);
  const signer = join(repo, ".git", "failing-signer");
  await writeExecutable(signer, "#!/bin/sh\nexit 1\n");
  await git(repo, "config", "commit.gpgsign", "true");
  await git(repo, "config", "gpg.format", "openpgp");
  await git(repo, "config", "gpg.program", signer);
  const result = await cleanupWorktree(repo, worktree, "task", "settle");
  assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-retain", path: worktree.path });
  assert.equal(await git(repo, "show", "pi-agent-retain:partial.txt"), "partial");
});

test("a failed commit keeps the worktree through pruning and reports the git error", async (t) => {
  const { repo, worktree } = await dirtyWorktree(t);
  await failCommits(repo, "commit refused by hook");
  const result = await cleanupWorktree(repo, worktree, "task", "settle");
  assert.deepEqual(result, {
    hasChanges: true,
    path: worktree.path,
    retained: true,
    error: "commit refused by hook",
  });
  await pruneWorktrees(repo);
  assert.equal(await exists(join(worktree.path, "partial.txt")), true);
});

test("a completion notification names the kept worktree and git error after a long answer, and shutdown keeps it", async (t) => {
  const env = await createUsageLimitEnv();
  t.after(() => {
    env.dispose();
  });
  const session = await env.childSession();
  const { repo, git } = await createRepo(t);
  await failCommits(repo, "commit refused by hook");
  setWorktreeIsolationEnabled(true);
  const { manager, runs } = harness();
  try {
    const id = manager.spawn(env.pi, env.context({ cwd: repo }), "implementer", "task", {
      description: "failing commit",
      isBackground: true,
      isolated: true,
      isolation: "worktree",
    });
    await waitFor(() => runs.length > 0, "the run started");
    const record = manager.getRecord(id);
    assert.ok(record?.worktree, "worktree created");
    const { path } = record.worktree;
    t.after(() => rm(path, { recursive: true, force: true }));
    await writeFile(join(path, "partial.txt"), "partial\n");
    runs[0].resolve({
      responseText: "x".repeat(2_000),
      session,
      aborted: false,
      steered: false,
    });
    await record.promise;
    assert.equal(record.status, "completed");
    for (const text of [record.result ?? "", formatTaskNotification(record, 500)]) {
      assert.ok(text.includes(path), "names the kept worktree");
      assert.match(text, /commit refused by hook/);
      assert.doesNotMatch(text, /cancelled/);
    }
    manager.dispose();
    await pruneWorktrees(repo);
    assert.equal(await exists(join(path, "partial.txt")), true);
    assert.ok((await git(repo, "worktree", "list", "--porcelain")).includes(path));
  } finally {
    manager.dispose();
    cleanupProviders();
  }
});
