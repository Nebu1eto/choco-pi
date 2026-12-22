import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  captureGitSnapshot,
  CheckpointError,
  restoreGitSnapshot,
  sessionCheckpointRef,
  type GitSnapshot,
} from "../profile/extensions/checkpoints/git-snapshot.ts";
import { restoreTurn } from "../profile/extensions/checkpoints/rollback.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";

const execFileAsync = promisify(execFile);
const REF = sessionCheckpointRef("rollback-safety");

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  return result.stdout.trim();
}

async function put(root: string, relativePath: string, content: string): Promise<void> {
  const file = path.join(root, relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function text(root: string, relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

function exists(root: string, relativePath: string): Promise<boolean> {
  return access(path.join(root, relativePath)).then(
    () => true,
    () => false,
  );
}

async function createRepository(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-rollback-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "-q", "-b", "main", ".");
  await put(root, "tracked.txt", "base\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", "base");
  return root;
}

async function createNestedRepository(root: string, relativePath: string): Promise<string> {
  const nested = path.join(root, relativePath);
  await mkdir(nested, { recursive: true });
  await git(nested, "init", "-q", "-b", "main", ".");
  await git(nested, "config", "maintenance.auto", "false");
  await put(nested, "work.txt", "committed\n");
  await git(nested, "add", "-A");
  await git(nested, "commit", "-qm", "unpushed");
  await put(nested, "work.txt", "dirty\n");
  return git(nested, "rev-parse", "HEAD");
}

function capture(root: string, previous?: GitSnapshot): Promise<GitSnapshot> {
  return captureGitSnapshot(root, { ref: REF, message: "test checkpoint", previous });
}

function blockedBy(...paths: string[]): (error: RuntimeValue) => true {
  return (error) => {
    assert.ok(error instanceof CheckpointError);
    assert.equal(error.kind, "blocked");
    for (const blocker of paths) assert.ok(error.message.includes(blocker), error.message);
    return true;
  };
}

for (const occupied of ["lib", "lib/inner"]) {
  test(`rollback stops before any change when a nested repository occupies ${occupied}`, async (t) => {
    const root = await createRepository(t);
    await put(root, occupied === "lib" ? "lib/source.txt" : "lib", "needed by the target\n");
    const target = await capture(root);

    await rm(path.join(root, "lib"), { recursive: true });
    const head = await createNestedRepository(root, occupied);
    await put(root, "tracked.txt", "newer\n");
    await put(root, "later.txt", "later\n");
    const safety = await capture(root, target);
    const index = await readFile(path.join(root, ".git", "index"));

    await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy(occupied));

    assert.equal(await git(path.join(root, occupied), "rev-parse", "HEAD"), head);
    assert.equal(await text(root, `${occupied}/work.txt`), "dirty\n");
    assert.equal(await text(root, "tracked.txt"), "newer\n");
    assert.equal(await text(root, "later.txt"), "later\n");
    assert.deepEqual(await readFile(path.join(root, ".git", "index")), index);
  });
}

test("a nested repository without commits is never removed", async (t) => {
  const root = await createRepository(t);
  await put(root, "vendor/lib/source.txt", "plain files at the checkpoint\n");
  const target = await capture(root);

  await rm(path.join(root, "vendor"), { recursive: true });
  const nested = path.join(root, "vendor/lib");
  await mkdir(nested, { recursive: true });
  await git(nested, "init", "-q", "-b", "main", ".");
  await put(nested, "draft.txt", "never committed\n");
  await assert.rejects(capture(root, target), CheckpointError);

  await put(root, ".gitignore", "vendor/\n");
  const safety = await capture(root, target);
  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("vendor/lib"));

  assert.equal(await text(root, "vendor/lib/draft.txt"), "never committed\n");
  assert.equal(await exists(root, "vendor/lib/.git/HEAD"), true);
  assert.equal(await exists(root, "vendor/lib/source.txt"), false);
});

test("rollback keeps submodule work when Git is told to recurse into submodules", async (t) => {
  const root = await createRepository(t);
  const upstream = await createRepository(t);
  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "sub");
  await git(root, "commit", "-qm", "submodule");
  await git(root, "config", "submodule.recurse", "true");
  const target = await capture(root);

  const submodule = path.join(root, "sub");
  await put(submodule, "tracked.txt", "local commit\n");
  await git(submodule, "commit", "-qam", "local");
  const head = await git(submodule, "rev-parse", "HEAD");
  await put(submodule, "tracked.txt", "dirty submodule\n");
  const safety = await capture(root, target);

  const outcome = await restoreGitSnapshot(root, target, safety);

  assert.equal(await git(submodule, "rev-parse", "HEAD"), head);
  assert.equal(await text(root, "sub/tracked.txt"), "dirty submodule\n");
  assert.deepEqual(outcome.keptRepositories, ["sub"]);
});

test("rollback stops before overwriting an ignored file the safety snapshot lacks", async (t) => {
  const root = await createRepository(t);
  await put(root, "settings.env", "old\n");
  await put(root, "same.env", "same\n");
  const target = await capture(root);

  await put(root, ".gitignore", "*.env\n");
  await put(root, "settings.env", "edited after it was ignored\n");
  const safety = await capture(root, target);
  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("settings.env"));
  assert.equal(await text(root, "settings.env"), "edited after it was ignored\n");
  assert.equal(await text(root, ".gitignore"), "*.env\n");
});

test("rollback stops when a checkpoint file is now a directory with ignored content", async (t) => {
  const root = await createRepository(t);
  await put(root, "build", "a file at the checkpoint\n");
  const target = await capture(root);

  await rm(path.join(root, "build"));
  await put(root, ".gitignore", "*.log\n");
  await put(root, "build/captured.txt", "captured\n");
  await put(root, "build/deep/run.log", "ignored\n");
  const safety = await capture(root, target);

  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("build/deep/run.log"));
  assert.equal(await text(root, "build/deep/run.log"), "ignored\n");
  assert.equal(await text(root, "build/captured.txt"), "captured\n");
});

test("rollback stops when an ignored symlink replaced a checkpoint directory", async (t) => {
  const root = await createRepository(t);
  const elsewhere = await createRepository(t);
  await put(root, "data/file.txt", "checkpoint\n");
  const target = await capture(root);

  await rm(path.join(root, "data"), { recursive: true });
  await symlink(elsewhere, path.join(root, "data"));
  await put(root, ".gitignore", "data\n");
  const safety = await capture(root, target);

  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("data"));
  assert.equal((await lstat(path.join(root, "data"))).isSymbolicLink(), true);
});

test("rollback swaps captured files, directories, and symlinks in both directions", async (t) => {
  const root = await createRepository(t);
  const elsewhere = await createRepository(t);
  await put(root, "swap", "file\n");
  await put(root, "tree/child.txt", "child\n");
  await put(root, "link/tracked.txt", "inside the repository\n");
  const target = await capture(root);

  await rm(path.join(root, "swap"));
  await rm(path.join(root, "tree"), { recursive: true });
  await rm(path.join(root, "link"), { recursive: true });
  await put(root, "swap/deep/child.txt", "nested\n");
  await put(root, "tree", "file now\n");
  await symlink(elsewhere, path.join(root, "link"));
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  assert.equal(await text(root, "swap"), "file\n");
  assert.equal(await text(root, "tree/child.txt"), "child\n");
  assert.equal(await text(root, "link/tracked.txt"), "inside the repository\n");

  await restoreGitSnapshot(root, safety, target);
  assert.equal(await text(root, "swap/deep/child.txt"), "nested\n");
  assert.equal(await text(root, "tree"), "file now\n");
  assert.equal((await lstat(path.join(root, "link"))).isSymbolicLink(), true);
  assert.equal(await text(elsewhere, "tracked.txt"), "base\n");
});

test("a cancelled rollback keeps an ignored file that already matched the checkpoint", async (t) => {
  const root = await createRepository(t);
  await put(root, "settings.env", "unchanged\n");
  await git(root, "add", "settings.env");
  const target = await capture(root);
  await put(root, ".gitignore", "*.env\n");
  await git(root, "rm", "-q", "--cached", "settings.env");
  const safety = await capture(root, target);

  await assert.rejects(
    restoreTurn(
      { cwd: root, navigateTree: () => Promise.resolve({ cancelled: true }) },
      target,
      "user-1",
      safety,
    ),
    /Conversation rewind was cancelled/,
  );
  assert.equal(await text(root, "settings.env"), "unchanged\n");
  assert.equal(await text(root, ".gitignore"), "*.env\n");
});

test("a failed rollback puts files back without removing ignored or linked files", async (t) => {
  const root = await createRepository(t);
  const elsewhere = await createRepository(t);
  await put(root, "link/tracked.txt", "inside the repository\n");
  const target = await capture(root);

  await put(root, ".gitignore", "secret.txt\n");
  await put(root, "secret.txt", "ignored\n");
  await rm(path.join(root, "link"), { recursive: true });
  await symlink(elsewhere, path.join(root, "link"));
  const safety = await capture(root, target);
  await writeFile(path.join(root, ".git", "index.lock"), "");

  await assert.rejects(restoreGitSnapshot(root, target, safety), /holding the index lock/);
  assert.equal(await text(root, "secret.txt"), "ignored\n");
  assert.equal(await text(root, ".gitignore"), "secret.txt\n");
  assert.equal((await lstat(path.join(root, "link"))).isSymbolicLink(), true);
  assert.equal(await text(elsewhere, "tracked.txt"), "base\n");
});

test("a rollback can rename a file by case only", async (t) => {
  const root = await createRepository(t);
  await put(root, "Notes.md", "checkpoint\n");
  const target = await capture(root);
  await rm(path.join(root, "Notes.md"));
  await put(root, "notes.md", "later\n");
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  assert.equal(await text(root, "Notes.md"), "checkpoint\n");
});

async function fingerprint(root: string, relativePath: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const visit = async (relative: string): Promise<void> => {
    const file = path.join(root, relative);
    const stats = await lstat(file, { bigint: true });
    const identity = `${stats.mode}:${stats.ino}`;
    if (stats.isDirectory()) {
      files.set(relative, identity);
      for (const name of await readdir(file)) {
        if (relative !== "." || name !== ".git") await visit(path.join(relative, name));
      }
      return;
    }
    const content = stats.isSymbolicLink()
      ? await readlink(file)
      : (await readFile(file)).toString("base64");
    files.set(relative, `${identity}:${stats.mtimeNs}:${content}`);
  };
  await visit(relativePath);
  return files;
}

async function assertBlockedUntouched(
  root: string,
  target: GitSnapshot,
  safety: GitSnapshot,
  directory: string,
): Promise<void> {
  const files = await fingerprint(root, ".");
  const index = await readFile(path.join(root, ".git", "index"));
  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy(`(${directory})`));
  assert.deepEqual(await fingerprint(root, "."), files);
  assert.deepEqual(await readFile(path.join(root, ".git", "index")), index);
}

async function trackDirectory(root: string, directory: string): Promise<void> {
  await put(root, `${directory}/a.txt`, "outer\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", "directory");
}

async function treeModes(root: string, snapshot: GitSnapshot, directory: string): Promise<string> {
  return git(root, "ls-tree", "-r", snapshot.worktreeTree, "--", directory);
}

for (const recreated of [false, true]) {
  const origin = recreated ? "after the directory was recreated" : "in place";
  test(`rollback stops when a nested repository was created ${origin} over tracked files`, async (t) => {
    const root = await createRepository(t);
    await trackDirectory(root, "lib");
    const target = await capture(root);

    if (recreated) await rm(path.join(root, "lib"), { recursive: true });
    await createNestedRepository(root, "lib");
    await put(root, "lib/dirty.txt", "uncommitted\n");
    await put(root, "tracked.txt", "newer\n");
    await put(root, "later.txt", "later\n");
    const safety = await capture(root, target);
    assert.match(await treeModes(root, safety, "lib"), /100644 blob \S+\tlib\/work\.txt/);

    await assertBlockedUntouched(root, target, safety, "lib");
  });
}

test("rollback stops for a nested repository without commits over tracked files", async (t) => {
  const root = await createRepository(t);
  await trackDirectory(root, "lib");
  const target = await capture(root);

  await git(path.join(root, "lib"), "init", "-q", "-b", "main", ".");
  await put(root, "lib/draft.txt", "never committed\n");
  await put(root, "tracked.txt", "newer\n");
  const safety = await capture(root, target);

  await assertBlockedUntouched(root, target, safety, "lib");
});

test("rollback finds a nested repository several levels above the changed file", async (t) => {
  const root = await createRepository(t);
  await trackDirectory(root, "packages/tool/src/deep");
  const target = await capture(root);

  await createNestedRepository(root, "packages/tool");
  await rm(path.join(root, "packages/tool/work.txt"));
  await put(root, "packages/tool/src/deep/a.txt", "edited inside\n");
  await put(root, "tracked.txt", "newer\n");
  const safety = await capture(root, target);

  await assertBlockedUntouched(root, target, safety, "packages/tool");
});

test("rollback stops when a linked worktree replaced tracked files", async (t) => {
  const root = await createRepository(t);
  const other = await createRepository(t);
  await trackDirectory(root, "lib");
  const target = await capture(root);

  await rm(path.join(root, "lib"), { recursive: true });
  await git(other, "worktree", "add", "-q", "-b", "side", path.join(root, "lib"));
  assert.equal((await lstat(path.join(root, "lib/.git"))).isFile(), true);
  await put(root, "lib/dirty.txt", "uncommitted\n");
  const safety = await capture(root, target);

  await assertBlockedUntouched(root, target, safety, "lib");
});

test("an unchanged nested repository recorded as files does not stop other files", async (t) => {
  const root = await createRepository(t);
  await trackDirectory(root, "lib");
  await createNestedRepository(root, "lib");
  await put(root, "lib/a.txt", "newer than the outer index\n");
  const target = await capture(root);
  assert.match(await treeModes(root, target, "lib"), /100644 blob \S+\tlib\/work\.txt/);

  await put(root, "tracked.txt", "newer\n");
  await put(root, "later.txt", "later\n");
  const safety = await capture(root, target);
  const nested = await fingerprint(root, "lib");

  const outcome = await restoreGitSnapshot(root, target, safety);
  assert.deepEqual(await fingerprint(root, "lib"), nested);
  assert.deepEqual(outcome.keptRepositories, ["lib"]);
  assert.equal(await text(root, "tracked.txt"), "base\n");
  assert.equal(await exists(root, "later.txt"), false);

  await restoreGitSnapshot(root, safety, target, outcome.keptRepositories);
  assert.deepEqual(await fingerprint(root, "lib"), nested);
  assert.equal(await text(root, "tracked.txt"), "newer\n");
  assert.equal(await text(root, "later.txt"), "later\n");
});

for (const change of ["edited", "added", "removed"]) {
  test(`rollback stops when a file was ${change} in a nested repository recorded as files`, async (t) => {
    const root = await createRepository(t);
    await trackDirectory(root, "lib");
    await createNestedRepository(root, "lib");
    const target = await capture(root);

    if (change === "edited") await put(root, "lib/work.txt", "edited\n");
    if (change === "added") await put(root, "lib/new.txt", "new\n");
    if (change === "removed") await rm(path.join(root, "lib/work.txt"));
    await put(root, "tracked.txt", "newer\n");
    const safety = await capture(root, target);

    await assertBlockedUntouched(root, target, safety, "lib");
  });
}

test("a nested repository keeps its files when only the outer index started listing them", async (t) => {
  const root = await createRepository(t);
  await createNestedRepository(root, "lib");
  const target = await capture(root);
  assert.match(await treeModes(root, target, "lib"), /^160000/);

  const blob = await git(root, "hash-object", "-w", "lib/work.txt");
  await git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},lib/work.txt`);
  await put(root, "tracked.txt", "newer\n");
  const safety = await capture(root, target);
  assert.match(await treeModes(root, safety, "lib"), /100644 blob/);
  const nested = await fingerprint(root, "lib");

  const outcome = await restoreGitSnapshot(root, target, safety);
  assert.deepEqual(await fingerprint(root, "lib"), nested);
  assert.deepEqual(outcome.keptRepositories, ["lib"]);
  assert.equal(await text(root, "tracked.txt"), "base\n");
});

for (const edited of [false, true]) {
  const result = edited ? "stops" : "continues";
  test(`rollback ${result} when files became a nested repository and were ${edited ? "edited" : "not edited"}`, async (t) => {
    const root = await createRepository(t);
    await trackDirectory(root, "lib");
    await put(root, ".gitattributes", "*.txt text eol=lf\n");
    const target = await capture(root);

    const nestedRoot = path.join(root, "lib");
    await git(nestedRoot, "init", "-q", "-b", "main", ".");
    await git(nestedRoot, "add", "-A");
    await git(nestedRoot, "commit", "-qm", "inner");
    if (edited) await put(root, "lib/a.txt", "edited inside\n");
    await git(root, "rm", "-qr", "--cached", "lib");
    await put(root, "tracked.txt", "newer\n");
    const safety = await capture(root, target);
    assert.match(await treeModes(root, safety, "lib"), /^160000/);

    if (edited) {
      await assertBlockedUntouched(root, target, safety, "lib");
      return;
    }
    const nested = await fingerprint(root, "lib");
    const outcome = await restoreGitSnapshot(root, target, safety);
    assert.deepEqual(await fingerprint(root, "lib"), nested);
    assert.deepEqual(outcome.keptRepositories, ["lib"]);
    assert.equal(await text(root, "tracked.txt"), "base\n");
  });
}

for (const interruption of ["cancelled", "failed"]) {
  test(`undoing a ${interruption} rollback leaves nested repositories alone`, async (t) => {
    const root = await createRepository(t);
    await trackDirectory(root, "blobs");
    await trackDirectory(root, "converted");
    await createNestedRepository(root, "blobs");
    await put(root, "blobs/a.txt", "newer than the outer index\n");
    await put(root, "converted/a.txt", "crlf\r\n");
    const target = await capture(root);

    const converted = path.join(root, "converted");
    await git(converted, "init", "-q", "-b", "main", ".");
    await git(converted, "add", "-A");
    await git(converted, "commit", "-qm", "inner");
    await git(root, "rm", "-qr", "-f", "--cached", "converted");
    await put(root, "tracked.txt", "newer\n");
    await put(root, "later/deep.txt", "later\n");
    const safety = await capture(root, target);
    const files = await fingerprint(root, "blobs");
    const convertedFiles = await fingerprint(root, "converted");
    const lock = path.join(root, ".git", "index.lock");
    if (interruption === "failed") await writeFile(lock, "");

    await assert.rejects(
      restoreTurn(
        { cwd: root, navigateTree: () => Promise.resolve({ cancelled: true }) },
        target,
        "user-1",
        safety,
      ),
      interruption === "failed" ? /holding the index lock/ : /Conversation rewind was cancelled/,
    );
    assert.deepEqual(await fingerprint(root, "blobs"), files);
    assert.deepEqual(await fingerprint(root, "converted"), convertedFiles);
    assert.equal(await text(root, "tracked.txt"), "newer\n");
    assert.equal(await text(root, "later/deep.txt"), "later\n");
  });
}

test("rollback leaves a submodule in place when the checkpoint predates it", async (t) => {
  const root = await createRepository(t);
  const upstream = await createRepository(t);
  const target = await capture(root);
  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "sub");
  await git(root, "commit", "-qm", "submodule");
  await put(root, "sub/dirty.txt", "uncommitted\n");
  const safety = await capture(root, target);
  const submodule = await fingerprint(root, "sub");

  const outcome = await restoreGitSnapshot(root, target, safety);
  assert.deepEqual(await fingerprint(root, "sub"), submodule);
  assert.deepEqual(outcome.keptRepositories, ["sub"]);
  assert.equal(await exists(root, ".gitmodules"), false);
});

const REPLACEMENTS = ["a nested repository", "a directory", "an edited file"] as const;

async function replacePath(
  root: string,
  relativePath: string,
  replacement: (typeof REPLACEMENTS)[number],
): Promise<string> {
  await rm(path.join(root, relativePath), { recursive: true });
  if (replacement === "a nested repository") {
    await createNestedRepository(root, relativePath);
    return `${relativePath}/work.txt`;
  }
  const file = replacement === "a directory" ? `${relativePath}/notes.txt` : relativePath;
  await put(root, file, "written after the snapshot\n");
  return file;
}

async function trapCheckout(root: string, script: string): Promise<void> {
  const trap = path.join(root, ".git", "trap.sh");
  const environment = "unset $(git rev-parse --local-env-vars)";
  await writeFile(trap, `#!/bin/sh\nset -e\n${environment}\n${script}\nexit 1\n`);
  await chmod(trap, 0o755);
  await git(root, "config", "filter.trap.clean", "cat");
  await git(root, "config", "filter.trap.smudge", trap);
  await git(root, "config", "filter.trap.required", "true");
}

for (const replacement of REPLACEMENTS) {
  for (const changed of [true, false]) {
    const kind = changed ? "a rolled back file" : "an unchanged file";
    test(`a cancelled rollback keeps ${replacement} that replaced ${kind}`, async (t) => {
      const root = await createRepository(t);
      await put(root, "spot", "checkpoint\n");
      const target = await capture(root);
      if (changed) await put(root, "spot", "newer\n");
      await put(root, "tracked.txt", "newer\n");
      const safety = await capture(root, target);
      let work = "";
      let files = new Map<string, string>();

      await assert.rejects(
        restoreTurn(
          {
            cwd: root,
            navigateTree: async () => {
              work = await replacePath(root, "spot", replacement);
              files = await fingerprint(root, "spot");
              return { cancelled: true };
            },
          },
          target,
          "user-1",
          safety,
        ),
        changed ? /could not be put back.*spot/ : /Conversation rewind was cancelled/,
      );
      assert.equal(await exists(root, work), true);
      assert.deepEqual(await fingerprint(root, "spot"), files);
      assert.equal(await text(root, "tracked.txt"), changed ? "base\n" : "newer\n");
    });
  }

  test(`rollback stops when ${replacement} replaced a file after the safety snapshot`, async (t) => {
    const root = await createRepository(t);
    await put(root, "spot", "checkpoint\n");
    const target = await capture(root);
    await put(root, "spot", "newer\n");
    await put(root, "tracked.txt", "newer\n");
    const safety = await capture(root, target);
    await replacePath(root, "spot", replacement);
    const files = await fingerprint(root, ".");

    await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("spot"));
    assert.deepEqual(await fingerprint(root, "."), files);
  });
}

test("rollback stops before deleting a file edited after the safety snapshot", async (t) => {
  const root = await createRepository(t);
  const target = await capture(root);
  await put(root, "later.txt", "later\n");
  const safety = await capture(root, target);
  await put(root, "later.txt", "edited since\n");

  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("later.txt"));
  assert.equal(await text(root, "later.txt"), "edited since\n");
});

test("recovery from a failed rollback keeps a nested repository created meanwhile", async (t) => {
  const root = await createRepository(t);
  await put(root, ".gitattributes", "zz.txt filter=trap\n");
  await put(root, "a.txt", "checkpoint\n");
  await put(root, "zz.txt", "checkpoint\n");
  const target = await capture(root);
  await put(root, "a.txt", "newer\n");
  await put(root, "zz.txt", "newer\n");
  const safety = await capture(root, target);
  await trapCheckout(root, `rm a.txt\ngit init -q a.txt\necho draft > a.txt/draft.txt`);

  await assert.rejects(restoreGitSnapshot(root, target, safety), /could not be put back.*a\.txt/);
  assert.equal(await text(root, "a.txt/draft.txt"), "draft\n");
  assert.equal(await exists(root, "a.txt/.git/HEAD"), true);
});

test("recovery from a failed rollback replaces a half-written file", async (t) => {
  const root = await createRepository(t);
  await put(root, ".gitattributes", "zz.txt filter=trap\n");
  await put(root, "a.txt", "checkpoint\n");
  const target = await capture(root);
  await put(root, "a.txt", "newer\n");
  const safety = await capture(root, target);
  await put(root, "zz.txt", "checkpoint\n");
  const trapped = await capture(root, safety);
  await put(root, "a.txt", "checkpoint\n");
  const broken = await capture(root, trapped);
  await rm(path.join(root, "zz.txt"));
  await put(root, "a.txt", "newer\n");
  const current = await capture(root, broken);
  await trapCheckout(root, "printf check > a.txt");

  await assert.rejects(restoreGitSnapshot(root, broken, current), /trap\.sh/);
  assert.equal(await text(root, "a.txt"), "newer\n");
  assert.equal(await exists(root, "zz.txt"), false);
});

test("rollback ignores index entries added after the safety snapshot", async (t) => {
  const root = await createRepository(t);
  await createNestedRepository(root, "lib");
  const target = await capture(root);
  await put(root, "tracked.txt", "newer\n");
  const safety = await capture(root, target);
  const nested = await fingerprint(root, "lib");
  await put(root, "unplanned.txt", "created since\n");
  for (const file of ["lib/work.txt", "unplanned.txt"]) {
    const blob = await git(root, "hash-object", "-w", file);
    await git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},${file}`);
  }

  await restoreGitSnapshot(root, target, safety);
  assert.deepEqual(await fingerprint(root, "lib"), nested);
  assert.equal(await text(root, "unplanned.txt"), "created since\n");
  assert.equal(await text(root, "tracked.txt"), "base\n");
});

test("rollback converts files with the attributes of the checkpoint", async (t) => {
  const root = await createRepository(t);
  await put(root, ".gitattributes", "*.txt text eol=crlf\n");
  await put(root, "sub/.gitattributes", "*.txt text eol=lf\n");
  await put(root, "data.txt", "checkpoint\r\n");
  await put(root, "sub/data.txt", "checkpoint\n");
  const target = await capture(root);
  await put(root, ".gitattributes", "*.txt -text\n");
  await put(root, "data.txt", "newer\n");
  await put(root, "sub/data.txt", "newer\n");
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  assert.equal(await text(root, "data.txt"), "checkpoint\r\n");
  assert.equal(await text(root, "sub/data.txt"), "checkpoint\n");
  await restoreGitSnapshot(root, safety, target);
  assert.equal(await text(root, "data.txt"), "newer\n");
});

async function configureFilter(
  root: string,
  clean: string,
  smudge: string,
  driver = "local",
): Promise<void> {
  await git(root, "config", `filter.${driver}.clean`, clean);
  await git(root, "config", `filter.${driver}.smudge`, smudge);
  await put(root, ".gitattributes", `*.cfg filter=${driver}\n`);
}

for (const driver of ["local", "unset", "unspecified"]) {
  test(`rollback stops before losing text that the clean filter "${driver}" removes`, async (t) => {
    const root = await createRepository(t);
    await configureFilter(root, "sed /^local/d", "cat", driver);
    await put(root, "app.cfg", "one\n");
    const target = await capture(root);
    await put(root, "app.cfg", "two\nlocal secret\n");
    await put(root, "later.cfg", "three\nlocal secret\n");
    await put(root, "tracked.txt", "newer\n");
    const safety = await capture(root, target);
    const files = await fingerprint(root, ".");

    await assert.rejects(
      restoreGitSnapshot(root, target, safety),
      blockedBy("app.cfg", "later.cfg"),
    );
    assert.deepEqual(await fingerprint(root, "."), files);
  });
}

for (const [kind, autocrlf, attributes, content] of [
  ["text that Git does not convert", "false", "", "two\r\n"],
  ["a file marked -text", "input", " -text", "two\r\n"],
  ["binary content", "input", "", "two\0\r\n"],
] as const) {
  test(`rollback stops when a filter drops the carriage returns of ${kind}`, async (t) => {
    const root = await createRepository(t);
    await configureFilter(root, "tr -d '\\r'", "cat");
    await put(root, ".gitattributes", `*.cfg filter=local${attributes}\n`);
    await git(root, "config", "core.autocrlf", autocrlf);
    await put(root, "app.cfg", "one\n");
    const target = await capture(root);
    await put(root, "app.cfg", content);
    const safety = await capture(root, target);

    await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("app.cfg"));
    assert.equal(await text(root, "app.cfg"), content);
  });
}

test("rollback replaces files whose filter restores them, whatever their line endings", async (t) => {
  const root = await createRepository(t);
  const swap = "tr A-Za-z N-ZA-Mn-za-m";
  await configureFilter(root, swap, swap);
  await git(root, "config", "filter.local.required", "true");
  await git(root, "config", "core.autocrlf", "input");
  await put(root, "app.cfg", "one\n");
  await put(root, "dos.cfg", "one\n");
  const target = await capture(root);
  await put(root, "app.cfg", "two\n");
  await put(root, "dos.cfg", "two\r\nthree\r\n");
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  assert.equal(await text(root, "app.cfg"), "one\n");
  assert.equal(await text(root, "dos.cfg"), "one\n");
});

test("rollback replaces files whose line endings Git converts", async (t) => {
  const root = await createRepository(t);
  await git(root, "config", "core.autocrlf", "true");
  await put(root, "unix.txt", "one\n");
  await put(root, "dos.txt", "one\r\n");
  const target = await capture(root);
  await put(root, "unix.txt", "two\n");
  await put(root, "dos.txt", "two\r\n");
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  assert.equal(await text(root, "unix.txt"), "one\r\n");
  assert.equal(await text(root, "dos.txt"), "one\r\n");
});

async function ignoreEnvFiles(root: string, attributes: string, content: string) {
  await put(root, ".gitattributes", attributes);
  await put(root, "settings.env", content);
  await git(root, "add", "-A");
  const target = await capture(root);
  await put(root, ".gitignore", "*.env\n");
  await git(root, "rm", "-q", "--cached", "settings.env");
  await put(root, "tracked.txt", "newer\n");
  return { target, safety: await capture(root, target) };
}

test("rollback stops before changing the line endings of an ignored file", async (t) => {
  const root = await createRepository(t);
  const { target, safety } = await ignoreEnvFiles(root, "*.env text eol=lf\n", "one\r\ntwo\r\n");
  const files = await fingerprint(root, ".");

  await assert.rejects(restoreGitSnapshot(root, target, safety), blockedBy("settings.env"));
  assert.deepEqual(await fingerprint(root, "."), files);
});

test("rollback does not rewrite an ignored file that a checkout would leave identical", async (t) => {
  const root = await createRepository(t);
  const { target, safety } = await ignoreEnvFiles(root, "*.env text eol=crlf\n", "one\r\ntwo\r\n");
  const file = await fingerprint(root, "settings.env");

  const outcome = await restoreGitSnapshot(root, target, safety);
  assert.deepEqual(outcome.keptFiles, ["settings.env"]);
  assert.deepEqual(await fingerprint(root, "settings.env"), file);
  assert.equal(await text(root, "tracked.txt"), "base\n");
});

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test(`rollback restores edits to ${flag} files and keeps the flag`, async (t) => {
    const root = await createRepository(t);
    await git(root, "update-index", `--${flag}`, "tracked.txt");
    const flags = await git(root, "ls-files", "-v");
    await put(root, "tracked.txt", "local settings\n");
    const target = await capture(root);
    assert.equal(await git(root, "show", `${target.worktreeTree}:tracked.txt`), "local settings");
    assert.equal(await git(root, "ls-files", "-v"), flags);

    await put(root, "tracked.txt", "newer settings\n");
    const safety = await capture(root, target);
    await restoreGitSnapshot(root, target, safety);
    assert.equal(await text(root, "tracked.txt"), "local settings\n");
    assert.equal(await git(root, "ls-files", "-v"), flags);
  });
}

for (const sparseIndex of [false, true]) {
  test(`a sparse checkout ${sparseIndex ? "with a sparse index " : ""}neither loses nor gains files`, async (t) => {
    const root = await createRepository(t);
    await put(root, "docs/guide.txt", "one\n");
    await put(root, "docs/draft.txt", "one\n");
    await put(root, "src/main.txt", "one\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "one");
    await put(root, "docs/guide.txt", "two\n");
    await git(root, "commit", "-qam", "two");
    await git(
      root,
      "sparse-checkout",
      "set",
      "--cone",
      ...(sparseIndex ? ["--sparse-index"] : []),
      "src",
    );
    assert.equal(await exists(root, "docs"), false);
    const target = await capture(root);
    assert.match(await treeModes(root, target, "docs"), /docs\/guide\.txt/);

    await git(root, "reset", "-q", "--hard", "HEAD~1");
    await put(root, "src/main.txt", "newer\n");
    await put(root, "docs/draft.txt", "outside the cone\n");
    await put(root, "docs/added.txt", "outside the cone\n");
    const safety = await capture(root, target);
    assert.equal(
      await git(root, "show", `${safety.worktreeTree}:docs/draft.txt`),
      "outside the cone",
    );

    await restoreGitSnapshot(root, target, safety);
    assert.equal(await text(root, "src/main.txt"), "one\n");
    assert.equal(await exists(root, "docs/guide.txt"), false);
    assert.equal(await exists(root, "docs/added.txt"), false);

    await restoreGitSnapshot(root, safety, target);
    assert.equal(await text(root, "src/main.txt"), "newer\n");
    assert.equal(await text(root, "docs/draft.txt"), "outside the cone\n");
    assert.equal(await text(root, "docs/added.txt"), "outside the cone\n");
    assert.equal(await exists(root, "docs/guide.txt"), false);
  });
}

test("rollback restores files whose names need quoting", async (t) => {
  const root = await createRepository(t);
  const names = ['"quoted".txt', "line\nbreak.txt", "Icon\r", "-dash.txt"];
  for (const name of names) await put(root, name, "checkpoint\n");
  const target = await capture(root);
  for (const name of names) await put(root, name, `newer ${name}\n`);
  const safety = await capture(root, target);

  await restoreGitSnapshot(root, target, safety);
  for (const name of names) assert.equal(await text(root, name), "checkpoint\n");
});
