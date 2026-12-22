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
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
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

for (const [setting, value] of [
  ["status.showUntrackedFiles", "no"],
  ["core.ignoreStat", "true"],
]) {
  test(`work is saved to a branch when ${setting} is ${value}`, async (t) => {
    const { repo, git } = await createRepo(t);
    await writeFile(join(repo, "removed.txt"), "fixture\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "more");
    await git(repo, "config", setting, value);
    const worktree = await createWorktree(repo, "hidden");
    assert.ok(worktree, "worktree created");
    t.after(() => rm(worktree.path, { recursive: true, force: true }));
    const created = setting === "status.showUntrackedFiles";
    if (created) await writeFile(join(worktree.path, "created.txt"), "created\n");
    else {
      await writeFile(join(worktree.path, "README.md"), "edited by the agent\n");
      await rm(join(worktree.path, "removed.txt"));
    }

    if (created) {
      const retained = await cleanupWorktree(repo, worktree, "task", "retain");
      assert.equal(retained.hasChanges, true);
    }
    const result = await cleanupWorktree(repo, worktree, "task", "settle");
    assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-hidden", path: worktree.path });
    const files = await git(repo, "ls-tree", "--name-only", "pi-agent-hidden");
    assert.equal(files, created ? "README.md\ncreated.txt\nremoved.txt" : "README.md");
    if (!created) {
      assert.equal(await git(repo, "show", "pi-agent-hidden:README.md"), "edited by the agent");
    }
  });
}

for (const flags of [["--skip-worktree"], ["--skip-worktree", "--assume-unchanged"]]) {
  test(`an edit to a file flagged ${flags.join(" ")} is saved to a branch`, async (t) => {
    const { repo, git } = await createRepo(t);
    const worktree = await createWorktree(repo, "flagged");
    assert.ok(worktree, "worktree created");
    t.after(() => rm(worktree.path, { recursive: true, force: true }));
    for (const flag of flags) await git(worktree.path, "update-index", flag, "README.md");
    await writeFile(join(worktree.path, "README.md"), "edited by the agent\n");

    const result = await cleanupWorktree(repo, worktree, "task");
    assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-flagged", path: worktree.path });
    assert.equal(await git(repo, "show", "pi-agent-flagged:README.md"), "edited by the agent");
  });
}

test("deleting a file flagged --skip-worktree is saved to a branch", async (t) => {
  const { repo, git } = await createRepo(t);
  const worktree = await createWorktree(repo, "flagged");
  assert.ok(worktree, "worktree created");
  t.after(() => rm(worktree.path, { recursive: true, force: true }));
  await git(worktree.path, "update-index", "--skip-worktree", "README.md");
  await rm(join(worktree.path, "README.md"));

  const result = await cleanupWorktree(repo, worktree, "task");
  assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-flagged", path: worktree.path });
  const changes = await git(repo, "diff", "--name-status", "HEAD", "pi-agent-flagged");
  assert.equal(changes, "D\tREADME.md");
});

for (const edited of [false, true]) {
  test(`a sparse worktree ${edited ? "saves files written outside" : "without edits is removed despite absent files outside"} its folders`, async (t) => {
    const { repo, git } = await createRepo(t);
    for (const file of ["src/main.txt", "docs/guide.txt", "docs/draft.txt"]) {
      await mkdir(join(repo, file, ".."), { recursive: true });
      await writeFile(join(repo, file), "fixture\n");
    }
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "folders");
    const worktree = await createWorktree(repo, "sparse");
    assert.ok(worktree, "worktree created");
    t.after(() => rm(worktree.path, { recursive: true, force: true }));
    await git(worktree.path, "sparse-checkout", "set", "--cone", "--sparse-index", "src");
    assert.equal(await exists(join(worktree.path, "docs")), false);
    if (!edited) {
      assert.deepEqual(await cleanupWorktree(repo, worktree, "task"), { hasChanges: false });
      assert.equal(await exists(worktree.path), false);
      return;
    }
    await mkdir(join(worktree.path, "docs"));
    await writeFile(join(worktree.path, "docs", "guide.txt"), "edited by the agent\n");
    await writeFile(join(worktree.path, "docs", "new.txt"), "created by the agent\n");

    const result = await cleanupWorktree(repo, worktree, "task");
    assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-sparse", path: worktree.path });
    assert.equal(
      await git(repo, "diff", "--name-status", "HEAD", "pi-agent-sparse"),
      "M\tdocs/guide.txt\nA\tdocs/new.txt",
    );
  });
}

for (const replaced of [false, true]) {
  test(`a flagged submodule ${replaced ? "replaced by a file is saved" : "that was never fetched is unchanged"}`, async (t) => {
    const upstream = await createRepo(t);
    const { repo, git } = await createRepo(t);
    await git(
      repo,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      upstream.repo,
      "sub",
    );
    await git(repo, "commit", "-qm", "submodule");
    const worktree = await createWorktree(repo, "link");
    assert.ok(worktree, "worktree created");
    t.after(() => rm(worktree.path, { recursive: true, force: true }));
    await git(worktree.path, "update-index", "--skip-worktree", "sub");
    if (!replaced) {
      assert.deepEqual(await cleanupWorktree(repo, worktree, "task"), { hasChanges: false });
      return;
    }
    await rm(join(worktree.path, "sub"), { recursive: true });
    await writeFile(join(worktree.path, "sub"), "written by the agent\n");

    const result = await cleanupWorktree(repo, worktree, "task");
    assert.deepEqual(result, { hasChanges: true, branch: "pi-agent-link", path: worktree.path });
    assert.equal(await git(repo, "show", "pi-agent-link:sub"), "written by the agent");
  });
}

test("a worktree is kept when a flagged file name is not valid UTF-8", async (t) => {
  const { repo, worktree, git } = await dirtyWorktree(t);
  const blob = await git(worktree.path, "rev-parse", "HEAD:README.md");
  const name = Buffer.from([0x62, 0xff, 0x64]);
  const updateIndex = async (option: string, input: Buffer) => {
    const running = run("git", ["update-index", "-z", option], { cwd: worktree.path });
    running.child.stdin?.end(input);
    await running;
  };
  await updateIndex(
    "--index-info",
    Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from([0])]),
  );
  const flagging = run("git", ["update-index", "--skip-worktree", "-z", "--stdin"], {
    cwd: worktree.path,
  });
  flagging.child.stdin?.end(Buffer.concat([name, Buffer.from([0])]));
  await flagging;

  const result = await cleanupWorktree(repo, worktree, "task");
  assert.equal(result.retained, true);
  assert.match(result.error ?? "", /not valid UTF-8/);
  assert.equal(await exists(join(worktree.path, "partial.txt")), true);
});

test("an ignored file stays the user's own rule and does not keep the worktree", async (t) => {
  const { repo, git } = await createRepo(t);
  await writeFile(join(repo, ".git", "excludes"), "*.log\n");
  await git(repo, "config", "core.excludesFile", join(repo, ".git", "excludes"));
  const worktree = await createWorktree(repo, "ignored");
  assert.ok(worktree, "worktree created");
  t.after(() => rm(worktree.path, { recursive: true, force: true }));
  await writeFile(join(worktree.path, "run.log"), "log\n");
  assert.deepEqual(await cleanupWorktree(repo, worktree, "task"), { hasChanges: false });
  assert.equal(await exists(worktree.path), false);
});

for (const committed of [false, true]) {
  test(`a worktree is kept when a nested repository ${committed ? "committed" : "left"} in it would be lost`, async (t) => {
    const { repo, worktree, git } = await dirtyWorktree(t);
    const nested = join(worktree.path, "tool");
    await git(worktree.path, "init", "-q", nested);
    await writeFile(join(nested, "work.txt"), "only here\n");
    await git(nested, "add", ".");
    await git(nested, "commit", "-qm", "unpushed");
    if (committed) {
      await git(worktree.path, "add", "-A");
      await git(worktree.path, "commit", "-qm", "agent commit");
    }

    const result = await cleanupWorktree(repo, worktree, "task", "settle");
    assert.equal(result.retained, true);
    assert.match(result.error ?? "", /tool/);
    assert.equal(await exists(join(nested, "work.txt")), true);
  });
}

test("a worktree is kept when a submodule edit is hidden by diff.ignoreSubmodules", async (t) => {
  const upstream = await createRepo(t);
  const { repo, git } = await createRepo(t);
  const allow = ["-c", "protocol.file.allow=always"];
  await git(repo, ...allow, "submodule", "add", "-q", upstream.repo, "sub");
  await git(repo, "commit", "-qm", "submodule");
  await git(repo, "config", "diff.ignoreSubmodules", "all");
  const worktree = await createWorktree(repo, "submodule");
  assert.ok(worktree, "worktree created");
  t.after(() => rm(worktree.path, { recursive: true, force: true }));
  await git(worktree.path, ...allow, "submodule", "update", "-q", "--init");
  await writeFile(join(worktree.path, "sub", "README.md"), "edited by the agent\n");
  await writeFile(join(worktree.path, "partial.txt"), "partial\n");

  const result = await cleanupWorktree(repo, worktree, "task", "settle");
  assert.equal(result.retained, true);
  assert.match(result.error ?? "", /sub/);
  assert.equal(await exists(join(worktree.path, "sub", "README.md")), true);
});
