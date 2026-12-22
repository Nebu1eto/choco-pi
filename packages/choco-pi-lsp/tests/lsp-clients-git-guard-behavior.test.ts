import assert from "node:assert/strict";
import test from "node:test";
import { isGitCommitOrPushAttempt } from "../clients/git-guard.ts";

const guarded = (command: string) => isGitCommitOrPushAttempt("bash", { command });

test("direct and prefixed git commit or push attempts are guarded", () => {
  for (const command of [
    "git commit -m x",
    "git push",
    "FOO=1 git push",
    "git -C repo commit",
    "git --git-dir=.git -c a=b push",
    "git -- commit",
    "nice -n 5 git commit",
    "sudo git commit",
    "/usr/bin/git push",
    "git${IFS}commit",
    "git$IFS$9push",
  ]) {
    assert.equal(guarded(command), true, command);
  }
});

test("a commit through exec_command is guarded like one through bash", () => {
  assert.equal(isGitCommitOrPushAttempt("exec_command", { cmd: "git commit -m x" }), true);
  assert.equal(isGitCommitOrPushAttempt("exec_command", { cmd: "git status" }), false);
});

test("read-only git usage and text mentions are allowed", () => {
  for (const command of [
    "git status",
    "git --help commit",
    "git -v push",
    "echo git commit",
    "grep 'git push' notes.txt",
    "printf 'git commit'",
    "ls -la",
  ]) {
    assert.equal(guarded(command), false, command);
  }
});

test("shell wrappers and substitutions are unwrapped", () => {
  for (const command of [
    "sh -c 'git commit'",
    "bash -lc -- 'git push'",
    "pwsh -Command git commit",
    "cmd /c git push",
    "busybox --run git commit",
    "x $(git push)",
    "x `git commit`",
    "cat <(git push)",
    'echo "$(git commit)"',
  ]) {
    assert.equal(guarded(command), true, command);
  }
  assert.equal(guarded("pwsh -EncodedCommand ZwBpAHQA"), false);
  assert.equal(guarded("echo '$(git push)'"), false);
});

test("only bash commands with a command string are inspected", () => {
  assert.equal(isGitCommitOrPushAttempt("read", { command: "git push" }), false);
  assert.equal(isGitCommitOrPushAttempt("bash", { cmd: "git push" }), true);
  assert.equal(isGitCommitOrPushAttempt("bash", { command: "  ", cmd: "git push" }), true);
  assert.equal(isGitCommitOrPushAttempt("bash", "git push"), false);
});
