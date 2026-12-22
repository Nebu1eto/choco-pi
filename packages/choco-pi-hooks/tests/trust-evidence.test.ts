import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import chocoPiHooks from "../src/extension.ts";
import type { JsonObject } from "../src/types.ts";
import { withdrawWorktree } from "../src/worktree-handover.ts";
import {
  childFires,
  registerChildren,
  type TrustSandbox,
  trustSandbox,
  type TrustSession,
  trustSession,
} from "./trust-harness.ts";

const run = promisify(execFile);
const BOTH = ["project", "user"];

async function claudeProject(t: TestContext): Promise<TrustSandbox> {
  const sandbox = await trustSandbox(t);
  await sandbox.writeAgentSettings({ hooks: sandbox.hook("user") });
  await sandbox.writeProject(".claude/settings.json", { hooks: sandbox.hook("project") });
  return sandbox;
}

async function piProject(t: TestContext): Promise<TrustSandbox> {
  const sandbox = await claudeProject(t);
  await sandbox.writeProject(".pi/settings.json", {});
  return sandbox;
}

async function trustedRoot(t: TestContext): Promise<{ sandbox: TrustSandbox; root: TrustSession }> {
  registerChildren(t, "child", "parent");
  const sandbox = await piProject(t);
  sandbox.store.set(sandbox.cwd, true);
  const root = await trustSession({ cwd: sandbox.cwd });
  await root.start();
  return { sandbox, root };
}

test("a session created through the SDK without settings does not run project hooks", async (t) => {
  const sandbox = await piProject(t);
  const { cwd, agentDir } = sandbox;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    extensionFactories: [chocoPiHooks],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader,
    modelRuntime,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => {
    session.dispose();
  });
  assert.equal(session.settingsManager.isProjectTrusted(), true, "the SDK trusts by default");
  await session.bindExtensions({});
  assert.deepEqual(await sandbox.ran(), ["user"]);
});

for (const mode of ["rpc", "json", "print"] as const)
  test(`${mode}: the host reporting trust is no evidence for project hooks`, async (t) => {
    const sandbox = await piProject(t);
    for (const reason of ["startup", "new", "resume", "fork", "reload"]) {
      const session = await trustSession({ cwd: sandbox.cwd, mode, hostTrusted: true });
      await session.start(reason);
      await session.shutdown();
      assert.deepEqual(await sandbox.ran(), ["user"], reason);
    }
  });

test("the terminal asks once more after a session-only approval, and not after a saved one", async (t) => {
  const sandbox = await piProject(t);
  const once = { cwd: sandbox.cwd, mode: "tui", hostTrusted: true } as const;
  const asked = await trustSession({ ...once, answer: () => "Trust for this session" });
  await asked.start();
  await asked.start("reload");
  await asked.shutdown();
  assert.equal(asked.prompts.length, 1);
  assert.deepEqual(await sandbox.ran(), [...BOTH, ...BOTH].sort());
  for (const folder of [sandbox.cwd, sandbox.root]) {
    const saved = await piProject(t);
    saved.store.set(folder === sandbox.cwd ? saved.cwd : saved.root, true);
    const session = await trustSession({ ...once, cwd: saved.cwd });
    await session.start();
    await session.shutdown();
    assert.deepEqual([session.prompts, await saved.ran()], [[], BOTH]);
  }
});

const NOT_APPROVALS = [
  ["-p", "--", "--approve"],
  ["--name", "-a"],
  ["--model", "--approve"],
  ["--append-system-prompt", "-a"],
  ["--agent-dir", "--approve"],
  ["--agent-dir", "x", "--", "-a"],
  ["--approve", "--no-approve"],
];

for (const flags of NOT_APPROVALS)
  test(`"${flags.join(" ")}" is no approval`, async (t) => {
    const sandbox = await claudeProject(t);
    process.argv.push(...flags);
    const session = await trustSession({ cwd: sandbox.cwd, mode: "print", hostTrusted: true });
    await session.start();
    await session.shutdown();
    assert.deepEqual(await sandbox.ran(), ["user"]);
  });

for (const flags of [
  ["--approve", "--", "--no-approve"],
  ["--approve", "--name", "-na"],
  ["--agent-dir", "x", "-a", "-p", "hello"],
])
  test(`"${flags.join(" ")}" is an approval`, async (t) => {
    const sandbox = await claudeProject(t);
    process.argv.push(...flags);
    const session = await trustSession({ cwd: sandbox.cwd, mode: "print", hostTrusted: true });
    await session.start();
    await session.shutdown();
    assert.deepEqual(await sandbox.ran(), BOTH);
  });

test("an option of another program that embeds Pi is no approval", async (t) => {
  const sandbox = await claudeProject(t);
  process.argv = [process.execPath, path.join(sandbox.root, "deploy.js"), "-a"];
  const session = await trustSession({ cwd: sandbox.cwd, mode: "print", hostTrusted: true });
  await session.start();
  await session.shutdown();
  assert.deepEqual(await sandbox.ran(), ["user"]);
});

const OLD_FIELD = "__choco_hook_worktree_path";
const handedOver = (sessionId = "root") => withdrawWorktree(sessionId, "agent");

for (const isolation of ["worktree", undefined])
  test(`a caller cannot name a trusted worktree (isolation ${isolation ?? "off"})`, async (t) => {
    const { sandbox, root } = await trustedRoot(t);
    const other = await sandbox.folder("other");
    const input: JsonObject = { prompt: "x", isolation, [OLD_FIELD]: other };
    await root.agentCall(input);
    assert.equal(handedOver(), undefined);
    assert.deepEqual(await childFires(sandbox, other), ["user"]);
  });

const createdBy = (command: string): JsonObject => ({ hooks: [{ type: "command", command }] });

async function rootWithWorktreeHook(
  t: TestContext,
  command: (directory: string) => string,
  preToolUse?: (directory: string) => string,
) {
  registerChildren(t, "child", "parent");
  const sandbox = await piProject(t);
  const worktree = await sandbox.folder("hook-worktree");
  const hooks = sandbox.hook("user");
  hooks.WorktreeCreate = [createdBy(command(worktree))];
  if (preToolUse) hooks.PreToolUse = [{ ...createdBy(preToolUse(worktree)), matcher: "Agent" }];
  await sandbox.writeAgentSettings({ hooks });
  sandbox.store.set(sandbox.cwd, true);
  const root = await trustSession({ cwd: sandbox.cwd });
  await root.start();
  return { sandbox, root, worktree };
}

const printPath = (directory: string) => `echo '${directory}'`;

test("a worktree made by a hook is trusted until it is removed", async (t) => {
  const { sandbox, root, worktree } = await rootWithWorktreeHook(t, printPath);
  const input: JsonObject = { isolation: "worktree", [OLD_FIELD]: sandbox.home };
  await root.agentCall(input);
  assert.equal(handedOver(), worktree);
  assert.equal(handedOver(), undefined, "one call takes it once");
  await root.agentCallEnds();
  assert.deepEqual(await childFires(sandbox, worktree), BOTH);
  root.removeWorktree(await realpath(worktree));
  assert.deepEqual(await childFires(sandbox, worktree), ["user"]);
});

test("a worktree made for a subagent is forgotten when that subagent ends", async (t) => {
  const { sandbox, worktree } = await rootWithWorktreeHook(t, printPath);
  const parent = await trustSession({
    cwd: sandbox.cwd,
    mode: "print",
    sessionId: "parent",
    parentSessionId: "root",
  });
  await parent.start();
  await parent.agentCall({ isolation: "worktree" });
  assert.ok((await childFires(sandbox, worktree, "parent")).includes("project"));
  await parent.shutdown();
  assert.equal(handedOver("parent"), undefined);
  assert.deepEqual(await childFires(sandbox, worktree), ["user"]);
});

const jsonPath = (directory: string) =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: directory },
  });

test("a path printed by a failed WorktreeCreate hook is not trusted", async (t) => {
  const { sandbox, root, worktree } = await rootWithWorktreeHook(
    t,
    (directory) => `echo '${jsonPath(directory)}'; exit 1`,
  );
  await root.agentCall({ isolation: "worktree" });
  assert.equal(handedOver(), undefined);
  assert.deepEqual(await childFires(sandbox, worktree), ["user"]);
});

test("a blocked Agent call leaves its worktree untrusted", async (t) => {
  const { sandbox, root, worktree } = await rootWithWorktreeHook(t, printPath, () => "exit 2");
  await root.agentCall({ isolation: "worktree" });
  assert.equal(handedOver(), undefined);
  assert.deepEqual((await childFires(sandbox, worktree)).includes("project"), false);
});

test("a worktree is withdrawn when its Agent call ends without starting an agent", async (t) => {
  const { sandbox, root, worktree } = await rootWithWorktreeHook(t, printPath);
  await root.agentCall({ isolation: "worktree" });
  await root.agentCallEnds();
  assert.equal(handedOver(), undefined);
  assert.deepEqual(await childFires(sandbox, worktree), ["user"]);
});

test("a worktree is withdrawn when the session is replaced", async (t) => {
  const { root } = await rootWithWorktreeHook(t, printPath);
  await root.agentCall({ isolation: "worktree" });
  await root.start("reload");
  assert.equal(handedOver(), undefined);
});

test("input rewritten by a PreToolUse hook keeps the worktree its own hook made", async (t) => {
  const rewrite = (directory: string) => {
    const updatedInput = { isolation: "worktree", [OLD_FIELD]: directory + "-other" };
    const specific = { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput };
    return `echo '${JSON.stringify({ hookSpecificOutput: specific })}'`;
  };
  const { root, worktree } = await rootWithWorktreeHook(t, printPath, rewrite);
  await root.agentCall({ isolation: "worktree" });
  assert.equal(handedOver(), worktree);
});

async function gitWorktree(sandbox: TrustSandbox, location: string): Promise<string> {
  const git = (...args: string[]) =>
    run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: sandbox.cwd,
    });
  await git("init", "-q");
  await git("add", "-A");
  await git("-c", "commit.gpgsign=false", "commit", "-qm", "init");
  const worktree = path.join(sandbox.root, location);
  await git("worktree", "add", "-q", "--detach", worktree);
  return worktree;
}

async function firesAfterDecline(
  sandbox: TrustSandbox,
  cwd: string,
  declined: string,
): Promise<string[]> {
  const child = await trustSession({
    cwd,
    mode: "print",
    sessionId: "child",
    parentSessionId: "root",
  });
  await child.start();
  await child.toolCall();
  assert.ok((await sandbox.ran()).includes("project"));
  const other = await trustSession({ cwd: declined, sessionId: "other" });
  await other.start();
  await other.command("untrust");
  await other.shutdown();
  await sandbox.ran();
  await child.toolCall();
  await child.shutdown();
  return sandbox.ran();
}

test("a saved refusal inside a trusted project wins for a subagent there", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  const approved = await sandbox.folder("clone/vendor/approved");
  assert.deepEqual(await childFires(sandbox, vendor), BOTH);
  sandbox.store.set(vendor, false);
  assert.deepEqual(await childFires(sandbox, vendor), ["user"]);
  assert.deepEqual(await childFires(sandbox, approved), ["user"]);
  sandbox.store.set(approved, true);
  assert.deepEqual(await childFires(sandbox, approved), BOTH);
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), BOTH);
});

test("a refusal above the project does not undo a more specific approval", async (t) => {
  const { sandbox } = await trustedRoot(t);
  sandbox.store.set(sandbox.root, false);
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), BOTH);
});

test("declining a nested folder in this process wins for a subagent there", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  sandbox.store.set(sandbox.cwd, null);
  const nested = await trustSession({ cwd: vendor, mode: "tui", sessionId: "nested" });
  await nested.start();
  await nested.shutdown();
  assert.equal(nested.prompts.length, 1);
  assert.equal(sandbox.store.get(vendor), null, "cancelling saves nothing");
  assert.deepEqual(await childFires(sandbox, vendor), ["user"]);
});

async function declineAndForget(sandbox: TrustSandbox, folder: string): Promise<void> {
  const other = await trustSession({ cwd: folder, sessionId: "other" });
  await other.start();
  await other.command("untrust");
  await other.shutdown();
  sandbox.store.set(folder, null);
  await sandbox.ran();
}

test("declining a folder above a running main session stops it and its subagents", async (t) => {
  registerChildren(t, "child");
  const sandbox = await piProject(t);
  const vendor = await sandbox.folder("clone/vendor");
  const sub = await sandbox.folder("clone/vendor/sub");
  sandbox.store.set(sandbox.cwd, true);
  const root = await trustSession({ cwd: sub });
  await root.start();
  const child = await trustSession({
    cwd: sub,
    mode: "print",
    sessionId: "child",
    parentSessionId: "root",
  });
  await child.start();
  assert.ok((await sandbox.ran()).includes("project"));

  await declineAndForget(sandbox, vendor);
  await child.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user"], "the subagent");
  await root.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user"], "the main session");
  await root.start("reload");
  assert.deepEqual(await sandbox.ran(), ["user"], "after a reload");
});

for (const approval of ["saved", "in this process"])
  test(`an approval ${approval} nearer than the declined folder keeps a main session trusted`, async (t) => {
    const sandbox = await piProject(t);
    const vendor = await sandbox.folder("clone/vendor");
    const tools = await sandbox.folder("clone/vendor/tools");
    const sub = await sandbox.folder("clone/vendor/tools/sub");
    sandbox.store.set(sandbox.cwd, true);
    if (approval === "saved") sandbox.store.set(tools, true);
    else {
      const approving = await trustSession({ cwd: tools, sessionId: "approving" });
      await approving.start();
      await approving.command("trust");
      await approving.shutdown();
      sandbox.store.set(tools, null);
    }
    const root = await trustSession({ cwd: sub });
    await root.start();
    await declineAndForget(sandbox, vendor);
    await root.toolCall();
    assert.deepEqual(await sandbox.ran(), BOTH);
  });

test("declining a folder in this process stops a subagent already running there", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  assert.deepEqual(await firesAfterDecline(sandbox, vendor, vendor), ["user"]);
});

test("declining a folder above a running subagent stops its project hooks", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  const sub = await sandbox.folder("clone/vendor/sub");
  assert.deepEqual(await firesAfterDecline(sandbox, sub, vendor), ["user"]);
});

test("declining a project folder stops a subagent running in its worktree copy", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  const worktree = await gitWorktree(sandbox, "worktree");
  const copy = path.join(worktree, "vendor");
  assert.deepEqual(await firesAfterDecline(sandbox, copy, vendor), ["user"]);
});

test("declining a folder leaves subagents in siblings and approved subfolders alone", async (t) => {
  const { sandbox } = await trustedRoot(t);
  const vendor = await sandbox.folder("clone/vendor");
  const sibling = await sandbox.folder("clone/vendor-tools");
  const approved = await sandbox.folder("clone/vendor/approved");
  sandbox.store.set(approved, true);
  assert.deepEqual(await firesAfterDecline(sandbox, sibling, vendor), BOTH);
  assert.deepEqual(await firesAfterDecline(sandbox, approved, vendor), BOTH);
});

for (const location of ["worktree", "clone/worktree"])
  test(`refusals hold in the Git worktree ${location}`, async (t) => {
    const { sandbox } = await trustedRoot(t);
    const vendor = await sandbox.folder("clone/vendor");
    const worktree = await gitWorktree(sandbox, location);
    const copy = path.join(worktree, "vendor");
    assert.deepEqual(await childFires(sandbox, copy), BOTH);
    sandbox.store.set(vendor, false);
    assert.deepEqual(await childFires(sandbox, copy), ["user"], "refused in the project");
    assert.deepEqual(await childFires(sandbox, worktree), BOTH);
    sandbox.store.set(worktree, false);
    assert.deepEqual(await childFires(sandbox, worktree), ["user"], "refused itself");
  });

test("a refusal in the project holds in a worktree made by a hook", async (t) => {
  const { sandbox, root, worktree } = await rootWithWorktreeHook(t, printPath);
  const vendor = await sandbox.folder("clone/vendor");
  const copy = await sandbox.folder("hook-worktree/vendor");
  await root.agentCall({ isolation: "worktree" });
  assert.ok((await childFires(sandbox, copy)).includes("project"));
  sandbox.store.set(vendor, false);
  assert.deepEqual(await childFires(sandbox, copy), ["user"]);
  assert.ok((await childFires(sandbox, worktree)).includes("project"));
});

test("a trust change that outlives its session leaves the old context alone", async (t) => {
  const sandbox = await piProject(t);
  const session = await trustSession({ cwd: sandbox.cwd });
  await session.start();
  const changed = session.command("trust");
  const replaced = session.start("reload");
  session.expireCommands();
  await assert.doesNotReject(changed);
  await replaced;
  assert.equal(sandbox.store.get(sandbox.cwd), true, "the decision itself is kept");
  assert.ok(!session.notices.some((notice) => notice.startsWith("Saved")));
});

test("a trust change replaced while hooks reload reports nothing to the old session", async (t) => {
  const sandbox = await piProject(t);
  const session = await trustSession({ cwd: sandbox.cwd });
  await session.start();
  const replaced: Promise<void>[] = [];
  await session.command("trust", () => {
    replaced.push(session.start("reload"));
    session.expireCommands();
  });
  await Promise.all(replaced);
  assert.equal(replaced.length, 1);
  assert.ok(!session.notices.some((notice) => notice.startsWith("Saved")));
});
